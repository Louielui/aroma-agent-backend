'use strict'

const chatRequest = require('../../core/operating/chatRequest')
const { randomUUID } = require('node:crypto')
const { calculate } = require('./ablation/precision')
const sources = require('../../memory/replySources')
const { MODELS } = require('./workspaceRuntime')
const { t } = require('../../i18n/t')
const { choose, workFamily } = require('./embeddedChatRouting')
const { validPreview } = require('../../../scripts/localBrain/workspaceAssetChanges/guest/answerPreview.cjs')

const PREFIX = '/api/v1/demo/unified-chat'
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MODES = ['auto', '9b', 'flash', 'tools']
const FILE = /^[a-z0-9][a-z0-9._-]{0,69}\.(?:pdf|xlsx|csv)$/i

function validFiles(files) {
  if (!Array.isArray(files) || files.length > 4) return false
  const names = new Set()
  return files.every(file => {
    if (!file || Object.keys(file).sort().join() !== 'base64,name' || typeof file.name !== 'string' || !FILE.test(file.name) || file.name.includes('..') ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(file.name) || names.has(file.name.toLowerCase()) ||
        typeof file.base64 !== 'string' || file.base64.length > 682668 || !/^[a-z0-9+/]+={0,2}$/i.test(file.base64)) return false
    names.add(file.name.toLowerCase())
    const data = Buffer.from(file.base64, 'base64')
    return data.length > 0 && data.length <= 512000 && data.toString('base64') === file.base64
  })
}

function workGuidance(history) {
  const prior = history.filter(row => row.role === 'user').slice(-2)
  if (!prior.length) return {}
  return { guidance: 'Prior Owner context, only where relevant: ' + prior.map(row => row.content.slice(0, 220)).join('\n') }
}

function context(conversation) {
  const history = []
  const recent = (conversation?.messages || []).slice(-16)
  for (const [index, row] of recent.entries()) {
    if (!['user', 'assistant'].includes(row.role) || typeof row.content !== 'string' ||
        row.sourceBound || row.images?.length || row.workspaceJobId ||
        (row.role === 'user' && recent[index + 1]?.workspaceJobId)) continue
    const previous = recent[index - 1]
    if (row.role === 'assistant' && previous?.role === 'user' && (previous.images?.length ||
      require('../../company/mailIntent').parseMailRequest(previous.content, recent.slice(0, index - 1)) ||
      require('../../context/gmailContextService').gmailIntent(previous.content) ||
      require('../../context/sevenShiftsReport').clockOutRequest(previous.content) ||
      require('../../context/sevenShiftsAttendance').attendanceRequest(previous.content) ||
      require('../../context/sevenShiftsComparison').comparisonRequest(previous.content))) continue
    if (require('../../memory/capturePolicy').exclusionReason(row.content, false)) continue
    history.push({ role: row.role, content: row.content.slice(0, 1200) })
  }
  while (JSON.stringify(history).length > 5000) history.shift()
  return history
}

function citations(hits) {
  const selected = new Map()
  for (const hit of hits) {
    if (!sources.ID.test(hit?.id || '') || !Number.isSafeInteger(hit.version) || hit.version < 1) continue
    selected.set(hit.id, { documentId: hit.id, date: hit.source?.at || null, version: hit.version, scope: 'private:owner' })
  }
  const value = { kind: 'memory_references_v1', claimsVerified: false, items: [...selected.values()] }
  return sources.validReceipt(value) ? value : null
}

function stream(req, res) {
  if (req.get('accept') !== 'text/event-stream') return { emit() {}, final: (status, body) => res.status(status).json(body) }
  res.set('Content-Type', 'text/event-stream; charset=utf-8')
  res.set('X-Accel-Buffering', 'no')
  res.flushHeaders()
  const emit = (type, values = {}) => { if (!res.destroyed) res.write('data: ' + JSON.stringify({ type, ...values }) + '\n\n') }
  return { emit, final(status, body) { emit('final', { status, body }); res.end() } }
}

function chatError(reason) {
  switch (reason) {
    case 'sandbox_host_headroom_unavailable': return { code: reason, message: t('unifiedChat.ram') }
    case 'sandbox_host_ram_floor': return { code: reason, message: t('unifiedChat.ramFloor') }
    case 'another_sandbox_is_active': return { code: reason, message: t('unifiedChat.sandboxBusy') }
    case 'sandbox_readiness_timeout': return { code: reason, message: t('unifiedChat.startTimeout') }
    case 'sandbox_inference_timeout': return { code: reason, message: t('unifiedChat.inferenceTimeout') }
    case 'benchmark_incomplete':
    case 'ollama_incomplete': return { code: reason, message: t('unifiedChat.incomplete') }
    case 'workspace_engine_identity_unconfirmed':
    case 'workspace_preview_mismatch': return { code: reason, message: t('unifiedChat.integrity') }
    case 'workspace_memory_unavailable': return { code: reason, message: t('unifiedChat.memoryUnavailable') }
    case 'workspace_companion_changed': return { code: reason, message: t('unifiedChat.companionChanged') }
    case 'workspace_local_companion_unavailable': return { code: reason, message: t('unifiedChat.workerUnavailable') }
    case 'another_work_job_active': return { code: reason, message: t('unifiedChat.workBusy') }
    default: return { code: 'workspace_command_unconfirmed', message: t('unifiedChat.unavailable') }
  }
}

function registerEmbeddedChat(router, demoGuard, ownerSession, workspace, conversationStore) {
  if (!workspace) return
  const busy = new Map()
  const authorize = (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const scope = ownerSession(req)
    if (!scope) return res.status(401).json({ error: 'owner_auth_required' })
    if (!workspace.active()) return res.status(404).json({ error: 'workspace_disabled' })
    if (req.method === 'POST' && (!chatRequest.sameOrigin(req) || !req.is('application/json'))) {
      return res.status(403).json({ error: 'same_origin_required' })
    }
    res.locals.workspaceScope = scope
    next()
  }
  router.get(PREFIX + '/status', demoGuard, authorize, (_, res) => res.json({ enabled: true, ready: workspace.ready() }))
  router.post(PREFIX + '/stop', demoGuard, authorize, (req, res) => {
    if (!req.body || Object.keys(req.body).sort().join() !== 'attempt,conversationId') return res.status(400).json({ error: 'chat_stop_invalid' })
    const { conversationId, attempt } = req.body ?? {}
    const current = ID.test(conversationId || '') && busy.get(conversationId)
    if (!current || !current.attempt || attempt !== current.attempt ||
        current.scope !== res.locals.workspaceScope || current.cancel.signal.aborted) {
      return res.status(409).json({ error: 'chat_stop_unconfirmed' })
    }
    current.cancel.abort()
    return res.status(202).json({ stopping: true })
  })
  router.post(PREFIX, demoGuard, authorize, async (req, res) => {
    const body = req.body
    if (!body || Array.isArray(body) || Object.keys(body).some(key => !['conversationId', 'message', 'model', 'files'].includes(key)) ||
        !ID.test(body.conversationId || '') || !MODES.includes(body.model) || typeof body.message !== 'string' ||
        !body.message.trim() || body.message.length > 1500 || !validFiles(body.files === undefined ? [] : body.files)) {
      return res.status(400).json({ error: { code: 'invalid_request', message: t('unifiedChat.invalid') } })
    }
    if (!workspace.ready()) return res.status(503).json({ error: chatError('workspace_local_companion_unavailable') })
    const { conversationId: id, model, files = [] } = body
    if (model === '9b' && files.length) return res.status(400).json({ error: { code: 'work_requires_flash', message: t('unifiedChat.workRequiresFlash') } })
    if (busy.has(id)) return res.status(409).json({ error: { code: 'conversation_busy', message: t('unifiedChat.busy') } })
    const out = stream(req, res), cancel = new AbortController()
    res.once('close', () => { if (!res.writableEnded) cancel.abort() })
    const message = body.message.trim(), scope = res.locals.workspaceScope
    const current = { scope, cancel, attempt: null }
    busy.set(id, current)
    try {
      const original = conversationStore.get(id), stamp = JSON.stringify(original ?? null)
      const history = context(original)
      const selected = choose(message, model, files, history)
      if (selected === '9b' || selected === 'flash') {
        current.attempt = randomUUID()
        out.emit('accepted', { attempt: current.attempt })
      }
      let reply, servedBy = null, memorySources = null, workspaceJobId, verifiedCalculation
      if (typeof selected === 'object') {
        let value
        try { value = calculate({ steps: [{ id: 'result', op: 'add', values: [selected.formula, '0'] }] }).result }
        catch (_) { return out.final(422, { error: { code: 'exact_calculation_invalid', message: t('unifiedChat.invalidCalculation') } }) }
        verifiedCalculation = { expression: selected.formula, value }
        reply = selected.formula + ' = ' + value
      } else {
        out.emit('memory_start')
        let memory
        try { memory = await workspace.recall(message, { references: sources.savedReferences(original) }) }
        catch { throw Error('workspace_memory_unavailable') }
        cancel.signal.throwIfAborted()
        if (!Array.isArray(memory)) throw Error('workspace_memory_unavailable')
        out.emit('memory_complete')
        if (selected === 'work') {
          // The workspace owns the job, its fixed capability registry, and all native approvals.
          out.emit('work_progress')
          const result = await workspace.request({ action: 'work/request', scope, memory,
            body: { family: workFamily(message, files), query: message, files, ...workGuidance(history) } }, cancel.signal)
          if (!ID.test(result?.id || '') || result.status !== 'PLANNING') throw Error('workspace_work_unconfirmed')
          workspaceJobId = result.id
          reply = t('unifiedChat.workStarted')
        } else {
          out.emit('model_start')
          let preview = ''
          const answer = await workspace.request({ action: 'chat/embedded', scope, memory,
            body: { mode: selected, text: message, history } }, cancel.signal, {
            onProgress(stage, text) {
              if (cancel.signal.aborted) return
              if (stage !== 'answer_preview') return out.emit(stage)
              if (validPreview(text) && text !== preview && text.startsWith(preview)) {
                preview = text
                out.emit(stage, { text })
              }
            }
          })
          const actual = answer?.engine, expected = MODELS[selected]
          if (actual?.localOnly !== true || actual.model !== expected.model || actual.engine !== expected.engine ||
              actual.thinking !== expected.thinking || typeof answer.answer !== 'string' || !answer.answer.trim()) {
            throw Error('workspace_engine_identity_unconfirmed')
          }
          if (!answer.answer.startsWith(preview)) throw Error('workspace_preview_mismatch')
          reply = answer.answer
          servedBy = 'local-workspace:' + actual.model
          memorySources = citations(memory)
        }
      }
      cancel.signal.throwIfAborted()
      let historySaved = false
      // Other classic routes can still append or delete this thread during inference.
      if (JSON.stringify(conversationStore.get(id) ?? null) === stamp) {
        try {
          conversationStore.appendTurn({ id, userText: message, replyText: reply, servedBy, memorySources, workspaceJobId })
          historySaved = true
        } catch (_) { /* The received reply still belongs to this browser turn. */ }
      }
      return out.final(200, { mode: 'chat', lane: 'chat', reply, servedBy, memorySources, historySaved, workspaceJobId, verifiedCalculation })
    } catch (error) {
      if (cancel.signal.aborted) {
        if (!res.destroyed) return out.final(409, { error: { code: 'chat_stopped', message: t('unifiedChat.stopped') } })
        return
      }
      return out.final(503, { error: chatError(error.message) })
    } finally { busy.delete(id) }
  })
}

module.exports = { registerEmbeddedChat }

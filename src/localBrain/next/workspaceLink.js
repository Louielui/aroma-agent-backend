'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { directory } = require('./experimentControl')
const { validPreview } = require('../../../scripts/localBrain/workspaceAssetChanges/guest/answerPreview.cjs')

const VERSION = 'owner-workspace-v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/
const LEASE_MS = 10000
const REQUEST_MS = 320000
const MAX_BYTES = 8 * 1024 * 1024
const PROGRESS_BYTES = 160000
const PREFIX = 'workspace-'
const PROBES = new Set(['preflight/ping', 'preflight/record'])
const isProbe = action => PROBES.has(action)
const ACTIONS = new Set(['chats/list', 'chats/create', 'chats/get', 'chat', 'chat/embedded', 'unload',
  'work/lessons', 'work/job', 'work/file', 'work/request', 'work/stop', 'work/review', 'work/confirm', 'work/cancel'])
const PROGRESS = new Set(['queued', 'switching', 'sandbox_starting', 'guest_initializing', 'network_verified',
  'engine_starting', 'model_loading', 'engine_ready', 'request_dispatched', 'prompt_processing', 'thinking', 'generating'])

function openLink(spool, bootCommit, { clock = Date.now, protectedHeartbeats = false } = {}) {
  if (!SHA.test(bootCommit)) throw Error('workspace_boot_invalid')
  const input = path.join(spool, 'requests'), output = path.join(spool, 'responses')
  for (const folder of [spool, input, output]) directory(folder)
  const keyFile = path.join(spool, 'key.hex')
  function read(file, limit) {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limit ||
        fs.realpathSync(file).toLowerCase() !== path.resolve(file).toLowerCase()) throw Error('workspace_frame_invalid')
    const bytes = fs.readFileSync(file)
    if (bytes.length !== stat.size) throw Error('workspace_frame_changed')
    return bytes
  }
  const key = read(keyFile, 80).toString('utf8').trim()
  if (!DIGEST.test(key)) throw Error('workspace_key_invalid')
  const hmac = payload => createHmac('sha256', Buffer.from(key, 'hex')).update(VERSION + '\n' + payload).digest('hex')
  function encode(value) {
    const payload = JSON.stringify({ version: VERSION, bootCommit, ...value })
    const wire = JSON.stringify({ payload, mac: hmac(payload) })
    if (Buffer.byteLength(wire) > MAX_BYTES) throw Error('workspace_frame_too_large')
    return wire
  }
  const write = (file, value) => fs.writeFileSync(file, encode(value), { flag: 'wx' })
  function readSigned(file, limit = MAX_BYTES) {
    try {
      const { payload, mac } = JSON.parse(read(file, limit))
      if (typeof payload !== 'string' || !DIGEST.test(mac) ||
          !timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(hmac(payload), 'hex'))) return null
      const value = JSON.parse(payload)
      return value.version === VERSION && value.bootCommit === bootCommit ? value : null
    } catch { return null }
  }
  function remove(file) {
    try { fs.unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const fileOf = (dir, id) => path.join(dir, PREFIX + id + '.json')
  const progressFile = id => path.join(output, PREFIX + id + '.stage.json')
  const heartbeats = [path.join(output, PREFIX + 'ready.json'), path.join(output, PREFIX + 'ready-alt.json')]
  // In formal use both slots are provisioned with protected Windows DACLs.
  // Updating in place preserves the file identity and ACL; never fall back to
  // creating, renaming or unlinking a missing or substituted protected slot.
  function slotIdentity(file, limit = 4096) {
    const stat = fs.lstatSync(file, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit) ||
        fs.realpathSync(file).toLowerCase() !== file.toLowerCase()) throw Error('workspace_heartbeat_slot_invalid')
    return stat.dev + ':' + stat.ino
  }
  function updateSlot(file, identity, wire, limit = 4096) {
    if (slotIdentity(file, limit) !== identity) throw Error('workspace_heartbeat_slot_invalid')
    const fd = fs.openSync(file, 'r+')
    try {
      const held = fs.fstatSync(fd, { bigint: true })
      if (held.dev + ':' + held.ino !== identity || held.nlink !== 1n) throw Error('workspace_heartbeat_slot_invalid')
      fs.writeFileSync(fd, wire)
      fs.ftruncateSync(fd, Buffer.byteLength(wire))
      if (slotIdentity(file, limit) !== identity) throw Error('workspace_heartbeat_slot_invalid')
    } finally { fs.closeSync(fd) }
  }
  function lease() {
    const now = clock()
    return heartbeats.map(file => readSigned(file, 4096)).filter(v => v && UUID.test(v.peer) && ['standby', 'active'].includes(v.mode) &&
      Number.isSafeInteger(v.at) && v.at <= now && now - v.at < LEASE_MS).sort((a, b) => b.at - a.at)[0] || null
  }
  function valid(value) {
    return (ACTIONS.has(value?.action) || isProbe(value?.action)) && DIGEST.test(value.scope) && value.body &&
      typeof value.body === 'object' && !Array.isArray(value.body)
  }
  async function request(frame, signal, { onProgress } = {}) {
    if (!valid(frame)) throw Error('workspace_command_invalid')
    const owner = lease()
    const probe = isProbe(frame.action)
    const expected = probe ? 'standby' : 'active'
    if (owner?.mode !== expected) throw Error('workspace_local_companion_unavailable')
    const id = randomUUID(), deadline = clock() + REQUEST_MS
    const sent = fileOf(input, id), reply = fileOf(output, id)
    const progress = frame.action === 'chat/embedded' ? progressFile(id) : null
    let sequence = 0
    write(sent, { id, peer: owner.peer, deadline, frame })
    try {
      if (probe) {
        const readback = readSigned(sent, 4096)
        if (readback?.id !== id || readback.peer !== owner.peer || readback.frame?.body?.nonce !== frame.body.nonce) {
          throw Error('workspace_preflight_exchange_unconfirmed')
        }
      }
      while (clock() < deadline) {
        signal?.throwIfAborted()
        const current = lease()
        if (current?.peer !== owner.peer || current.mode !== expected) throw Error('workspace_companion_changed')
        if (progress && onProgress) {
          const event = readSigned(progress, PROGRESS_BYTES)
          if (event?.id === id && event.peer === owner.peer && event.scope === frame.scope &&
              Number.isSafeInteger(event.sequence) && event.sequence > sequence &&
              (PROGRESS.has(event.stage) || (event.stage === 'answer_preview' && validPreview(event.text)))) {
            sequence = event.sequence
            onProgress(event.stage, event.text)
          }
        }
        const result = readSigned(reply)
        if (result) {
          if (result.id !== id || result.peer !== owner.peer || result.scope !== frame.scope) throw Error('workspace_receipt_mismatch')
          if (result.error) throw Error(result.error)
          return result.body
        }
        await delay(125, undefined, { signal })
      }
      throw Error('workspace_command_unconfirmed')
    } finally {
      remove(sent)
      remove(reply)
      if (progress) remove(progress)
      if (probe && (fs.existsSync(sent) || fs.existsSync(reply))) throw Error('workspace_preflight_exchange_unconfirmed')
    }
  }
  async function serve(handler, abort, { peer = randomUUID(), heartbeat = () => ({ mode: 'active' }),
    allow = frame => !isProbe(frame.action), lockPath = path.join(output, PREFIX + 'owner.lock'), onClose = async () => {} } = {}) {
    if (!UUID.test(peer)) throw Error('workspace_companion_invalid')
    let identities
    try { if (protectedHeartbeats) identities = heartbeats.map(slotIdentity) }
    catch { throw Error('workspace_heartbeat_slot_invalid') }
    const seen = new Map()
    let slot = 0
    const active = new Set()
    function announce() {
      const i = (slot++) % heartbeats.length, file = heartbeats[i]
      const pulse = { ...heartbeat(), peer, at: clock() }
      if (identities) updateSlot(file, identities[i], encode(pulse))
      else { remove(file); write(file, pulse) }
    }
    if (lease()) throw Error('workspace_companion_already_running')
    const lock = lockPath
    fs.writeFileSync(lock, peer, { flag: 'wx' })
    let pulseError
    const pulse = setInterval(() => {
      try { announce() } catch (error) { pulseError = error; abort.abort() }
    }, 2000)
    try {
      announce()
      while (!abort.signal.aborted) {
        const now = clock()
        for (const [id, deadline] of seen) if (deadline < now) seen.delete(id)
        for (const name of fs.readdirSync(input)) {
          const id = name.slice(PREFIX.length, -5)
          if (!name.startsWith(PREFIX) || !name.endsWith('.json') || !UUID.test(id) || seen.has(id)) continue
          if (active.size >= 12 || seen.size >= 4096) break
          const source = fileOf(input, id), value = readSigned(source)
          if (!value || value.id !== id || value.peer !== peer || !Number.isSafeInteger(value.deadline) ||
              value.deadline <= now || value.deadline > now + REQUEST_MS || !valid(value.frame)) continue
          seen.set(id, value.deadline)
          const handle = async () => {
            const cancel = new AbortController()
            const check = setInterval(() => {
              if (abort.signal.aborted || clock() >= value.deadline || !fs.existsSync(source)) cancel.abort()
            }, 125)
            const response = { id, peer, scope: value.frame.scope }
            let sequence = 0, lastStage = null, stageIdentity, previousPreview = ''
            const onProgress = (stage, details) => {
              const preview = stage === 'answer_preview'
              const draft = preview ? details?.text : undefined
              if (value.frame.action !== 'chat/embedded' || sequence >= 512 || cancel.signal.aborted || !fs.existsSync(source)) return
              if (preview ? !validPreview(draft) || draft === previousPreview || !draft.startsWith(previousPreview) :
                !PROGRESS.has(stage) || stage === lastStage || (stage === 'generating' && previousPreview)) return
              if (preview) previousPreview = draft
              lastStage = stage
              const event = { ...response, sequence: ++sequence, stage, ...(preview ? { text: draft } : {}) }
              const file = progressFile(id)
              try {
                if (stageIdentity) updateSlot(file, stageIdentity, encode(event), PROGRESS_BYTES)
                else { write(file, event); stageIdentity = slotIdentity(file, PROGRESS_BYTES) }
                if (!fs.existsSync(source)) remove(file)
              } catch (_) { /* A missed progress notification does not confirm or replace the result. */ }
            }
            try {
              try {
                if (!allow(value.frame)) throw Error('workspace_disabled')
                response.body = await handler(value.frame, cancel.signal, onProgress)
                if (!allow(value.frame)) throw Error('workspace_disabled')
              }
              catch (error) { response.error = /^[a-z_]{1,70}$/.test(error.message) ? error.message : 'workspace_command_unconfirmed' }
              if (!cancel.signal.aborted && !abort.signal.aborted && clock() < value.deadline && fs.existsSync(source)) {
                write(fileOf(output, id), response)
                if (!fs.existsSync(source)) remove(fileOf(output, id))
              }
            } finally { clearInterval(check) }
          }
          const job = handle().catch(() => abort.abort()).finally(() => active.delete(job))
          active.add(job)
        }
        await delay(125)
      }
      if (pulseError) throw pulseError
    } finally {
      clearInterval(pulse)
      try {
        await Promise.allSettled(active)
        await onClose()
      } finally {
        try {
          for (const [i, file] of heartbeats.entries()) if (readSigned(file, 4096)?.peer === peer) {
            if (identities) updateSlot(file, identities[i], '')
            else remove(file)
          }
        } finally { if (fs.readFileSync(lock, 'utf8') === peer) remove(lock) }
      }
    }
  }
  return { ready: () => lease()?.mode === 'active', readiness: lease, request, serve }
}

module.exports = { openLink, isProbe }

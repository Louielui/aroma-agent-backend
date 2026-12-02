'use strict'

const { sameOrigin } = require('../../core/operating/chatRequest')
const path = require('node:path')

const PREFIX = '/api/v1/demo/workspace'
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const FILENAME = /^[a-z0-9][a-z0-9._-]{0,69}\.(?:xlsx|csv|md)$/i
const exact = (value, keys) => Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key)))
const query = value => typeof value === 'string' && value.trim() && value.length <= 1800

function chat(body) {
  return exact(body, ['conversationId', 'text', 'mode']) && ID.test(body.conversationId || '') &&
    query(body.text) && ['9b', 'flash'].includes(body.mode)
}

function work(body) {
  return exact(body, ['family', 'query', 'guidance', 'files', 'retryOf']) && query(body.query) &&
    typeof body.family === 'string' && /^[a-z_]{1,30}$/.test(body.family) &&
    (body.guidance === undefined || (typeof body.guidance === 'string' && body.guidance.length <= 500)) &&
    (body.retryOf === undefined || body.retryOf === '' || ID.test(body.retryOf)) &&
    (body.files === undefined || (Array.isArray(body.files) && body.files.length <= 4 &&
      body.files.every(file => exact(file, ['name', 'base64']) && typeof file.name === 'string' &&
        typeof file.base64 === 'string' && file.base64.length <= 682668)))
}

function registerWorkspace(router, demoGuard, ownerSession, workspace) {
  if (!workspace) return
  const authorize = (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!workspace.active()) return res.status(404).json({ error: 'workspace_disabled' })
    const scope = ownerSession(req)
    if (!scope) return res.status(401).json({ error: 'owner_auth_required' })
    if (req.method === 'POST' && (!sameOrigin(req) || !req.is('application/json'))) {
      return res.status(403).json({ error: 'same_origin_required' })
    }
    res.locals.workspaceScope = scope
    next()
  }

  router.get(PREFIX + '/status', demoGuard, authorize, (_req, res) => res.json({
    ready: workspace.ready(), modes: ['9b', 'flash'], idleMs: 900000,
  }))
  for (const [url, file] of Object.entries({ '/demo/workspace': 'index.html',
    '/demo/workspace/app.js': 'app.js', '/demo/workspace/work.js': 'work.js', '/demo/workspace/style.css': 'style.css' })) {
    router.get(url, demoGuard, authorize, (_req, res) => {
      res.set('Content-Security-Policy', "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
      res.sendFile(path.join(__dirname, 'workspaceUi', file))
    })
  }

  const route = (method, path, action, parse, ground) => router[method](PREFIX + path, demoGuard, authorize, async (req, res) => {
    const body = parse(req)
    if (!body) return res.status(400).json({ error: 'workspace_input_invalid' })
    if (!workspace.ready()) return res.status(503).json({ error: 'workspace_local_companion_unavailable' })
    const controller = new AbortController()
    res.once('close', () => { if (!res.writableEnded) controller.abort() })
    try {
      const memory = ground ? await workspace.recall(body[ground]) : undefined
      controller.signal.throwIfAborted()
      const result = await workspace.request({ action, scope: res.locals.workspaceScope, body, memory }, controller.signal)
      if (controller.signal.aborted) return
      if (action === 'work/file') {
        if (result?.name !== body.name || typeof result.data !== 'string') throw Error('workspace_invalid_artifact')
        const data = Buffer.from(result.data, 'base64')
        if (data.toString('base64') !== result.data) throw Error('workspace_invalid_artifact')
        res.set('X-Content-Type-Options', 'nosniff')
        return res.type('application/octet-stream').attachment(body.name).send(data)
      }
      res.json(result)
    } catch (error) {
      if (controller.signal.aborted) return
      if (['work_not_found', 'verified_artifact_missing', 'chat_missing'].includes(error.message)) {
        return res.status(404).json({ error: error.message })
      }
      res.status(503).json({ error: 'workspace_command_unconfirmed' })
    }
  })

  const empty = () => ({})
  const id = req => ID.test(req.params.id || '') && { id: req.params.id }
  route('get', '/chats', 'chats/list', empty)
  route('get', '/chats/:id', 'chats/get', id)
  route('post', '/chats', 'chats/create', req => exact(req.body, []) && {})
  route('post', '/chat', 'chat', req => chat(req.body) && req.body, 'text')
  route('post', '/unload', 'unload', req => exact(req.body, []) && {})
  route('get', '/work/lessons', 'work/lessons', empty)
  route('get', '/work/job/:id', 'work/job', id)
  route('get', '/work/file/:id/:name', 'work/file', req => id(req) && FILENAME.test(req.params.name || '') &&
    !req.params.name.includes('..') && { id: req.params.id, name: req.params.name })
  route('post', '/work/request', 'work/request', req => work(req.body) && req.body, 'query')
  route('post', '/work/stop', 'work/stop', req => exact(req.body, ['id']) && ID.test(req.body.id || '') && req.body)
  route('post', '/work/review', 'work/review', req => exact(req.body, ['id', 'version', 'action']) &&
    /^xx-[a-f0-9-]{36}$/.test(req.body.id || '') && Number.isSafeInteger(req.body.version) &&
    ['approve', 'retire'].includes(req.body.action) && req.body)
  for (const op of ['confirm', 'cancel']) route('post', '/work/' + op, 'work/' + op, req =>
    exact(req.body, ['nonce']) && ID.test(req.body.nonce || '') && req.body)
}

module.exports = { registerWorkspace }

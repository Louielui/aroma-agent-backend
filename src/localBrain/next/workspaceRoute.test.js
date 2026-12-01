'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const express = require('express')
const { once } = require('node:events')
const { registerWorkspace } = require('./workspaceRoute')

const JOB = '81d58e14-b35d-4b8f-99a5-e7f111a7ef01'

async function fixture(t) {
  const app = express()
  const calls = []
  const phase = { enabled: false, ready: false }
  app.use(express.json())
  registerWorkspace(app, (_req, _res, next) => next(), req => req.get('x-fixture-owner') || null, {
    active: () => phase.enabled,
    ready: () => phase.ready,
    request: async (frame) => { calls.push(frame); return { status: 'VERIFIED', id: JOB } },
    recall: async query => [{ id: 'xx-example', version: 2, text: query }],
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const oldPort = process.env.LOCAL_APP_PORT, oldLocal = process.env.LOCAL_BRAIN_ONLY
  process.env.LOCAL_APP_PORT = String(server.address().port)
  process.env.LOCAL_BRAIN_ONLY = '1'
  t.after(() => {
    if (oldPort === undefined) delete process.env.LOCAL_APP_PORT
    else process.env.LOCAL_APP_PORT = oldPort
    if (oldLocal === undefined) delete process.env.LOCAL_BRAIN_ONLY
    else process.env.LOCAL_BRAIN_ONLY = oldLocal
  })
  const send = (route, body, owner = 'owner-a', suppliedOrigin = origin) => fetch(origin + '/api/v1/demo/workspace/' + route, {
    method: body === undefined ? 'GET' : 'POST', headers: { origin: suppliedOrigin, 'content-type': 'application/json', 'x-fixture-owner': owner },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { send, phase, calls }
}

test('workspace needs activation, an Owner session, same origin and a ready local companion', async t => {
  const { send, phase, calls } = await fixture(t)
  assert.equal((await send('status')).status, 404)
  phase.enabled = true
  assert.equal((await send('status', undefined, '')).status, 401)
  assert.equal((await send('chat', { conversationId: JOB, text: 'fixture', mode: 'flash' }, 'owner-a', 'http://other.invalid')).status, 403)
  assert.equal((await send('chat', { conversationId: JOB, text: 'fixture', mode: 'flash' })).status, 503)
  assert.equal(calls.length, 0)
})

test('formal chat and work use the server Owner session and canonical grounding, and approvals are outside the browser relay', async t => {
  const { send, phase, calls } = await fixture(t)
  phase.enabled = phase.ready = true
  assert.equal((await send('chat', { conversationId: JOB, text: 'fixture', mode: '9b', owner: 'other' })).status, 400)
  assert.equal((await send('work/approve', { id: JOB })).status, 404)
  assert.equal((await send('chat', { conversationId: JOB, text: 'fixture', mode: 'flash' })).status, 200)
  assert.equal((await send('work/job/' + JOB, undefined, 'owner-b')).status, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].action, 'chat')
  assert.equal(calls[0].scope, 'owner-a')
  assert.deepEqual(calls[0].memory, [{ id: 'xx-example', version: 2, text: 'fixture' }])
  assert.equal(calls[1].action, 'work/job')
  assert.equal(calls[1].scope, 'owner-b')
  assert.equal(calls[1].body.id, JOB)
})

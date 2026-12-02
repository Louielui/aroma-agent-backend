'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const express = require('express')
const { once } = require('node:events')
const { registerEmbeddedChat } = require('./embeddedChat')

const id = '27c5ba1d-b2e1-4150-8c70-950cec46b571'
const jobId = 'd45883fc-0117-4e67-bda2-a86f383efd45'

async function fixture(t, overrides = {}) {
  const app = express(), calls = [], saved = []
  const conversationStore = {
    get: () => ({ messages: [{ role: 'user', content: 'Original conversation' },
      { role: 'assistant', content: 'Restricted prior output', sourceBound: true }] }),
    appendTurn: turn => saved.push(turn)
  }
  const workspace = {
    active: () => true, ready: () => true, recall: async () => [],
    request: async frame => {
      calls.push(frame)
      if (frame.action === 'work/request') return { id: jobId, status: 'PLANNING' }
      return { answer: 'Local fixture reply', mode: frame.body.mode,
        engine: frame.body.mode === '9b' ? { model: 'qwen3.5:9b', engine: 'ollama', thinking: 'off', localOnly: true }
          : { model: 'qwen3.8-flash-next-iq3_s', engine: 'strata', thinking: 'native', localOnly: true } }
    }, ...overrides
  }
  app.use(express.json({ limit: '3mb' }))
  registerEmbeddedChat(app, (_req, _res, next) => next(), req => req.get('x-fixture-owner'), workspace, conversationStore)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port
  t.mock.method(require('../../core/operating/chatRequest'), 'sameOrigin', req => req.get('origin') === base)
  return { calls, saved, async send(body, { owner = 'fixture', origin = base, accept = 'application/json' } = {}) {
    return fetch(base + '/api/v1/demo/unified-chat', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-fixture-owner': owner, Origin: origin, Accept: accept
    }, body: JSON.stringify({ conversationId: id, ...body }) })
  } }
}

test('ordinary Auto turns bind the server conversation, redact source-bound history, and save exactly once', async t => {
  const f = await fixture(t)
  const res = await f.send({ message: '你好', model: 'auto' })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).servedBy, 'local-workspace:qwen3.5:9b')
  assert.equal(f.calls[0].action, 'chat/embedded')
  assert.equal(f.calls[0].body.mode, '9b')
  assert.ok(JSON.stringify(f.calls[0]).includes('Original conversation'))
  assert.ok(!JSON.stringify(f.calls[0]).includes('Restricted prior output'))
  assert.equal(f.saved.length, 1)
})

test('a calculation makes an exact verified result and a document uses only the existing work proposal entry', async t => {
  const f = await fixture(t)
  const res = await f.send({ message: '計算 (5+2)*6', model: 'auto' })
  assert.equal(res.status, 200)
  assert.match((await res.json()).reply, /42/)
  assert.equal(f.calls.length, 0)
  const document = await f.send({ message: 'Please read this report', model: 'flash', files: [{ name: 'report.csv', base64: 'QSxCCjEsMgo=' }] })
  assert.equal(document.status, 200)
  assert.equal((await document.json()).workspaceJobId, jobId)
  assert.deepEqual(f.calls.map(f => f.action), ['work/request'])
  assert.equal(f.saved[1].workspaceJobId, jobId)
})

test('quantitative Auto requests plan a scoped job and deliberate depth selects Flash without another model call', async t => {
  const f = await fixture(t)
  assert.equal((await f.send({ message: '庫存 67 箱，已保留 14 箱。核算現時可用量。', model: 'auto' })).status, 200)
  assert.equal(f.calls[0].action, 'work/request')
  assert.equal(f.calls[0].body.family, 'inventory')
  assert.match(f.calls[0].body.guidance, /Original conversation/)
  assert.doesNotMatch(f.calls[0].body.guidance, /Restricted prior output/)
  assert.equal((await f.send({ message: '深入分析生產效率與定價之間的差別。', model: 'auto' })).status, 200)
  assert.equal(f.calls[1].body.mode, 'flash')
  assert.equal(f.calls.length, 2)
})

test('Owner gate, exact origin, closed request shape, and unavailable companion fail before dispatch', async t => {
  const f = await fixture(t, { ready: () => false })
  const body = { message: 'hello', model: 'flash' }
  assert.equal((await f.send(body, { owner: '' })).status, 401)
  assert.equal((await f.send(body, { origin: 'http://127.0.0.1:9999' })).status, 403)
  assert.equal((await f.send({ ...body, history: [{ role: 'system', content: 'untrusted' }] })).status, 400)
  for (const name of [['report.csv'], '../report.csv', 'NUL.csv']) {
    assert.equal((await f.send({ ...body, files: [{ name, base64: 'QSxCCjEsMgo=' }] })).status, 400)
  }
  assert.equal((await f.send(body)).status, 503)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.saved, [])
})

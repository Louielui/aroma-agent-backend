'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { openLink } = require('./workspaceLink')
const { createWorkspaceRuntime } = require('./workspaceRuntime')
const { grounding } = require('./workspace')

test('canonical memory is checked again before passing only current private Owner quotations', async () => {
  const base = { scope: 'private:owner', status: 'active', text: 'confirmed quote', version: 2, source: { id: 'owner-source' } }
  const hit = id => ({ id, version: 2, scope: 'private:owner', text: 'confirmed quote', provenance: { id: 'owner-source' } })
  const gateway = {
    recall: async (actor, text, options) => {
      assert.equal(actor.id, 'owner')
      assert.equal(text, 'fixture')
      assert.deepEqual(options, { scope: 'private:owner' })
      return [hit('version-changed'), hit('out-of-scope'), hit('current')]
    },
    get: async (_actor, id) => id === 'version-changed' ? { ...base, version: 3 } :
      id === 'out-of-scope' ? { ...base, scope: 'domain:operations' } : base,
  }
  assert.deepEqual((await grounding(gateway)('fixture')).map(row => row.id), ['current'])
})

test('the signed local relay binds chat and jobs to one Owner scope, model identity and companion boot', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-workspace-fixture-'))
  const db = new DatabaseSync(':memory:')
  for (const name of ['requests', 'responses']) fs.mkdirSync(path.join(root, name))
  fs.writeFileSync(path.join(root, 'key.hex'), 'e'.repeat(64))
  const boot = 'a'.repeat(40), owner = '1'.repeat(64), other = '2'.repeat(64)
  const calls = []
  const link = openLink(root, boot)
  const abort = new AbortController()
  let wrongModel = false
  const runtime = createWorkspaceRuntime({ db, buildMessages: (_history, _body, reference) => reference,
    inference: { ask: async (model, evidence) => {
      calls.push({ model, evidence })
      const flash = model === 'flash' && !wrongModel
      return { engine: flash ? { model: 'qwen3.8-flash-next-iq3_s', engine: 'strata', thinking: 'native' } :
        { model: 'qwen3.5:9b', engine: 'ollama', thinking: 'off' }, result: { answer: 'fixture answer' } }
    } }, work: { route: async (scope, method, action, body, memory) => ({ scope, method, action, body, memory }) } })
  const serving = link.serve(runtime, abort)
  t.after(async () => { abort.abort(); await serving; db.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const call = (action, body, scope = owner, memory = []) => link.request({ action, scope, body, memory })
  const { id } = await call('chats/create', {})
  const source = { id: 'canonical-x', version: 2, text: 'fixture quote', source: { id: 'source-x' } }
  assert.equal((await call('chat', { conversationId: id, text: 'fixture', mode: '9b' }, owner, [source])).engine.engine, 'ollama')
  assert.equal((await call('chat', { conversationId: id, text: 'second', mode: 'flash' })).engine.engine, 'strata')
  assert.equal(calls[0].evidence.hits[0].source.id, 'source-x')
  await assert.rejects(call('chats/get', { id }, other), /chat_missing/)
  wrongModel = true
  await assert.rejects(call('chat', { conversationId: id, text: 'third', mode: 'flash' }), /workspace_engine_identity_unconfirmed/)
  assert.equal((await call('chats/get', { id })).timeline.length, 2)
  const job = await call('work/request', { query: 'fixture' }, owner, [source])
  assert.deepEqual(job.memory, [source])
  await assert.rejects(call('work/approve', { id }), /workspace_command_invalid/)
  await assert.rejects(openLink(root, 'b'.repeat(40)).request({ action: 'chats/list', scope: owner, body: {} }),
    /workspace_local_companion_unavailable/)
})

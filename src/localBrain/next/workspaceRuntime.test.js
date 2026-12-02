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

test('the Owner resume command chooses active recovery or probe-only standby and refuses stale activation', () => {
  const { recoveryAction } = require('../../../scripts/localBrain/ownerWorkspace.cjs')
  assert.equal(recoveryAction('resume', null, 'current boot'), 'prepare')
  assert.equal(recoveryAction('resume', 'current boot', 'current boot'), 'start')
  assert.throws(() => recoveryAction('resume', 'prior boot', 'current boot'), /workspace_stale_activation_requires_native_recovery/)
})

test('the saved resume binding accepts only exact pointers to approved release evidence', t => {
  const { readResumeTicket, saveResumeTicket } = require('../../../scripts/localBrain/ownerWorkspace.cjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-resume-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'resume.json')
  const pointer = { candidate: 'a'.repeat(40), deployment: 'd45883fc-0117-4e67-bda2-a86f383efd45', receiptSha256: 'b'.repeat(64) }
  saveResumeTicket(file, pointer)
  assert.deepEqual(readResumeTicket(file), pointer)
  assert.throws(() => readResumeTicket(path.join(root, 'missing.json')), /phase1_evidence_invalid/)
  fs.writeFileSync(file, JSON.stringify({ ...pointer, grant: true }))
  assert.throws(() => readResumeTicket(file), /workspace_resume_ticket_invalid/)
})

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

test('signed embedded progress and history cross the real local relay without changing workspace timelines', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-chat-'))
  const db = new DatabaseSync(':memory:')
  const delay = require('node:timers/promises').setTimeout
  for (const name of ['requests', 'responses']) fs.mkdirSync(path.join(root, name))
  fs.writeFileSync(path.join(root, 'key.hex'), 'e'.repeat(64))
  const link = openLink(root, 'a'.repeat(40)), abort = new AbortController(), seen = []
  const history = [{ role: 'user', content: 'Use the first quantity.' }]
  const runtime = createWorkspaceRuntime({ db, buildMessages: rows => rows, work: {},
    inference: { ask: async (_model, messages, progress, options) => {
      assert.deepEqual(messages, history)
      assert.equal(options.preview, true)
      progress('model_loading'); await delay(350)
      progress('raw_provider_output'); progress('thinking'); await delay(350)
      progress('answer_preview', { text: 'fixture' }); await delay(350)
      progress('answer_preview', { text: 'fixture <think>hidden' })
      return { engine: { model: 'qwen3.8-flash-next-iq3_s', engine: 'strata', thinking: 'native' }, result: { answer: 'fixture answer' } }
    } } })
  const serving = link.serve(runtime, abort)
  t.after(async () => { abort.abort(); await serving; db.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const frame = { action: 'chat/embedded', scope: '1'.repeat(64), body: { text: 'Follow-up', mode: 'flash', history }, memory: [] }
  const result = await link.request(frame, undefined, { onProgress: (stage, text) => seen.push(text ? [stage, text] : stage) })
  assert.equal(result.answer, 'fixture answer')
  assert.deepEqual(seen, ['model_loading', 'thinking', ['answer_preview', 'fixture']])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_chats').get().n, 0)
  assert.ok(!fs.readdirSync(path.join(root, 'responses')).some(f => f.endsWith('.stage.json')))
  await assert.rejects(link.request({ ...frame, body: { ...frame.body, history: [{ role: 'system', content: 'invalid' }] } }), /workspace_command_invalid/)
})

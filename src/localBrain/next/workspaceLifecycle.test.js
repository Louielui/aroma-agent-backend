'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const express = require('express')
const { test } = require('node:test')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const { setTimeout: wait } = require('node:timers/promises')
const { workspaceControl, workspaceStamp, control } = require('./experimentControl')
const { openLink } = require('./workspaceLink')
const { binding, serviceProbe, startProbeWatcher, validProof } = require('./workspacePreflight')
const { runWorkspaceCompanion } = require('./workspaceCompanion')
const { createWorkspaceAccess } = require('./workspace')
const { registerWorkspace } = require('./workspaceRoute')
const { createPhase1Operation } = require('../../repositoryPromotion/phase1Operation')
const { createWorkspaceRuntime } = require('./workspaceRuntime')
const { DatabaseSync } = require('node:sqlite')

function spoolFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-lifecycle-'))
  const spool = path.join(root, 'spool')
  for (const dir of [spool, path.join(spool, 'requests'), path.join(spool, 'responses')]) fs.mkdirSync(dir)
  fs.writeFileSync(path.join(spool, 'key.hex'), 'a'.repeat(64))
  const companions = []
  t.after(async () => {
    for (const entry of companions) entry.abort.abort()
    await Promise.allSettled(companions.map(entry => entry.running))
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, spool, companions }
}

test('standby, same-boot probe, Owner approval, chat, stop, restart and disable share one isolated lifecycle', async t => {
  const { root, spool, companions } = spoolFixture(t)
  const paths = ['workspace-ready.json', 'workspace-ready-alt.json'].map(name => path.join(spool, 'responses', name))
  for (const file of paths) fs.writeFileSync(file, '')
  const slots = paths.map(file => fs.statSync(file, { bigint: true }).ino)
  const boot = 'b'.repeat(40), candidate = 'c'.repeat(40), deployment = randomUUID(), bootedAt = new Date().toISOString()
  const receiptSha256 = 'd'.repeat(64)
  const stamp = workspaceStamp(boot, bootedAt)
  const marker = workspaceControl(root)
  assert.equal(marker.current(), null)
  const prepare = binding({ deployment, receiptSha256, bootedAt })
  let proof, generations = 0, opened = 0, closed = 0, lookups = 0
  const stopped = []
  const link = openLink(spool, boot, { protectedHeartbeats: true })
  const listener = openLink(spool, boot, { protectedHeartbeats: true })
  const privateLock = path.join(root, 'private-owner.lock')
  const start = (preparation, peer = randomUUID()) => {
    const abort = new AbortController()
    const running = runWorkspaceCompanion({ link, marker, stamp, preparation, abort, peer, lockPath: privateLock,
      saveProof: (_, value) => { proof = value },
      onStopped: id => { stopped.push(id) },
      openRuntime() {
        assert.equal(marker.current(), stamp)
        opened++
        const db = new DatabaseSync(':memory:')
        const handle = createWorkspaceRuntime({ db, buildMessages: () => [], inference: {
          ask() {
            generations++
            return {engine:{model:'qwen3.5:9b',engine:'ollama',thinking:'off'},result:{answer:'fixture answer'}}
          },
        }, work: {} })
        return { handle, close() { closed++; db.close() } }
      },
    })
    const entry = { abort, running, peer }
    companions.push(entry)
    return entry
  }

  const access = createWorkspaceAccess({ boot, bootedAt, marker, link: () => listener,
    gateway: { recall() { lookups++; return [] }, get() { throw Error('unused') } } })
  const app = express()
  app.use(express.json())
  registerWorkspace(app, (_req, _res, next) => next(), req => req.get('x-fixture-owner') || null, access)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const oldPort = process.env.LOCAL_APP_PORT, oldLocal = process.env.LOCAL_BRAIN_ONLY
  process.env.LOCAL_APP_PORT = String(server.address().port)
  process.env.LOCAL_BRAIN_ONLY = '1'
  t.after(async () => {
    if (oldPort === undefined) delete process.env.LOCAL_APP_PORT
    else process.env.LOCAL_APP_PORT = oldPort
    if (oldLocal === undefined) delete process.env.LOCAL_BRAIN_ONLY
    else process.env.LOCAL_BRAIN_ONLY = oldLocal
    await new Promise(resolve => server.close(resolve))
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const http = (endpoint, data, owner = 'synthetic-owner') => fetch(origin + '/api/v1/demo/workspace/' + endpoint, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-fixture-owner': owner },
    body: data === undefined ? undefined : JSON.stringify(data)
  })
  const waitReady = async mode => {
    for (let remaining = 100; remaining > 0; remaining--) {
      if (listener.readiness()?.mode === mode) return
      await wait(30)
    }
    assert.fail('expected companion mode ' + mode)
  }
  assert.equal((await http('status')).status, 404)
  const first = start(prepare)
  assert.equal(listener.readiness().mode, 'standby')
  assert.equal((await http('chats', {})).status, 404)
  await assert.rejects(listener.request({action:'chats/create',scope:receiptSha256,body:{}}, AbortSignal.timeout(1200)),
    /workspace_local_companion_unavailable/)
  assert.equal(opened, 0)
  assert.equal(generations, 0)
  assert.equal(lookups, 0)
  await assert.rejects(serviceProbe(listener, { bootedAt:'2001-01-01T00:00:00.000Z', pid:17 }), /workspace_preflight_binding_invalid/)
  const stopProbe = startProbeWatcher({link:()=>listener,marker,bootedAt,pid:17})
  t.after(stopProbe)
  for (let n = 0; n < 100 && !proof; n++) await wait(30)
  stopProbe()
  const expected = { deployment, receiptSha256, bootedAt, peer: first.peer, pid: 17 }
  assert.equal(validProof(proof, expected), true)
  for (let n = 0; n < 50 && fs.readdirSync(path.join(spool,'requests')).length; n++) await wait(30)
  assert.deepEqual(fs.readdirSync(path.join(spool,'requests')), [])
  assert.deepEqual(fs.readdirSync(path.join(spool,'responses')).sort(), paths.map(file=>path.basename(file)).sort())
  for (const change of [{pid:18}, {receiptSha256:'e'.repeat(64)}, {bootedAt:'2001-01-01T00:00:00.000Z'}]) {
    assert.equal(validProof(proof, {...expected,...change }), false)
  }
  const approvals = createPhase1Operation({ store: {save(){}},
    inspect: () => ({ peer: first.peer, marker: marker.current() }),
    apply(_scope, snapshot, guard) { guard(); marker.set(snapshot.marker, stamp); return {complete:true} }
  })
  const pending = await approvals.prepare({ operation:'enable', candidate, deployment })
  assert.equal(marker.current(), null)
  assert.equal((await http('status')).status, 404)
  await pending.confirm(pending.challenge)
  assert.equal(control(root).current(), null)
  const anotherBoot = createWorkspaceAccess({ boot, bootedAt:'2001-01-01T00:00:00.000Z', marker, link:()=>listener })
  assert.equal(anotherBoot.active(), false)
  await waitReady('active')
  assert.equal((await http('status',undefined,'')).status, 401)
  assert.equal((await http('status')).status, 200)
  const created = await http('chats', {})
  assert.equal(created.status, 200)
  const { id } = await created.json()
  const answer = await http('chat', { conversationId:id, text:'fixture', mode:'9b' })
  assert.equal(answer.status, 200)
  assert.equal((await answer.json()).answer, 'fixture answer')
  assert.equal(generations, 1)
  assert.equal(lookups, 1)
  first.abort.abort()
  await first.running
  assert.equal(listener.readiness(), null)
  assert.equal(closed, 1)
  assert.deepEqual(stopped, [first.peer])
  const second = start(null)
  assert.equal(listener.readiness().mode, 'active')
  assert.equal(validProof(proof, {...expected,peer:second.peer}), false)
  marker.set(stamp, null)
  await second.running
  assert.equal((await http('status')).status, 404)
  assert.equal(listener.readiness(), null)
  assert.deepEqual(stopped, [first.peer, second.peer])
  assert.deepEqual(paths.map(file=>fs.statSync(file,{bigint:true}).ino), slots)
  assert.equal(generations, 1)
  assert.equal(opened, 1)
  assert.equal(fs.existsSync(privateLock), false)
})

test('missing protected slots are refused rather than given inherited reply ACLs', async t => {
  const { spool } = spoolFixture(t)
  const link = openLink(spool, 'c'.repeat(40), {protectedHeartbeats:true})
  await assert.rejects(link.serve(()=>{},new AbortController()), /workspace_heartbeat_slot_invalid/)
  assert.deepEqual(fs.readdirSync(path.join(spool,'responses')), [])
})

test('swapping a protected slot while the companion holds it stops readiness without making a replacement', async t => {
  const { spool, companions } = spoolFixture(t)
  const folder = path.join(spool, 'responses')
  const primary = path.join(folder, 'workspace-ready.json'), secondary = path.join(folder, 'workspace-ready-alt.json')
  fs.writeFileSync(primary, '')
  fs.writeFileSync(secondary, '')
  const link = openLink(spool, 'e'.repeat(40), {protectedHeartbeats:true})
  const abort = new AbortController()
  const running = link.serve(() => {}, abort)
  companions.push({ abort, running })
  const displaced = path.join(folder, 'displaced-slot')
  fs.renameSync(primary, displaced)
  fs.writeFileSync(primary, 'replacement')
  await assert.rejects(running, /workspace_heartbeat_slot_invalid/)
  assert.equal(fs.readFileSync(primary, 'utf8'), 'replacement')
  assert.equal(link.readiness(), null)
})


'use strict'

const { randomUUID, createHash } = require('node:crypto')
const { isProbe } = require('./workspaceLink')
const { ID } = require('../../repositoryPromotion/phase1Operation')
const DIGEST = /^[a-f0-9]{64}$/
const MAX_PREPARATION_MS = 15 * 60 * 1000
const SYNTHETIC = 'owner-workspace-channel-fixture-v1'
const fields = ['deployment', 'receiptSha256', 'bootedAt']

function binding(value) {
  if (!value || Object.keys(value).sort().join() !== fields.slice().sort().join() ||
      !ID.test(value.deployment) || !DIGEST.test(value.receiptSha256) ||
      !validTime(value.bootedAt)) throw Error('workspace_preflight_binding_invalid')
  return Object.fromEntries(fields.map(k => [k, value[k]]))
}

function validTime(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
}

const matches = (left, right) => fields.every(key => left[key] === right[key])
const preflightScope = createHash('sha256').update(SYNTHETIC).digest('hex')

function workerProbe({ binding: expected, active, save, clock = Date.now }) {
  const checked = binding(expected)
  let pending, recorded = false
  return async frame => {
    if (active() || !isProbe(frame.action) || frame.scope !== preflightScope || recorded) throw Error('workspace_preflight_not_permitted')
    const b = frame.body
    const details = binding(Object.fromEntries(fields.map(k => [k, b[k]])))
    if (!matches(details, checked) || b.fixture !== SYNTHETIC || !ID.test(b.nonce) ||
        !Number.isSafeInteger(b.pid) || b.pid <= 0 || !ID.test(b.peer) ||
        Object.keys(b).sort().join(',') !== 'bootedAt,deployment,fixture,nonce,peer,pid,receiptSha256') {
      throw Error('workspace_preflight_binding_invalid')
    }
    if (frame.action === 'preflight/ping') {
      pending = { ...b, observedAt: clock() }
      return { fixture: SYNTHETIC, nonce: b.nonce, peer: b.peer }
    }
    if (!pending || clock() - pending.observedAt > 12000 ||
        Object.keys(b).some(key => b[key] !== pending[key])) throw Error('workspace_preflight_exchange_unconfirmed')
    const proof = { ...details, fixture: SYNTHETIC, peer: b.peer, pid: b.pid, nonce: b.nonce,
      checkedAt: new Date(clock()).toISOString(), requestCreateReadDelete: true, responseReadDelete: true }
    await save(proof)
    recorded = true
    return { recorded: true }
  }
}

async function serviceProbe(link, { bootedAt, pid, signal }) {
  const ready = link.readiness()
  if (ready?.mode !== 'standby') throw Error('workspace_preflight_not_permitted')
  const material = binding(ready.preparation)
  if (material.bootedAt !== bootedAt) throw Error('workspace_preflight_binding_invalid')
  const body = { ...material, fixture: SYNTHETIC, peer: ready.peer, pid, nonce: randomUUID() }
  const base = { scope: preflightScope, body }
  const deadline = AbortSignal.timeout(10000)
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
  const reply = await link.request({ ...base, action: 'preflight/ping' }, bounded)
  if (reply?.fixture !== SYNTHETIC || reply.nonce !== body.nonce || reply.peer !== body.peer) {
    throw Error('workspace_preflight_exchange_unconfirmed')
  }
  // request() resolves only after its signed reply was read and both channel
  // paths were cleaned. A second signed frame records that observed exchange.
  const result = await link.request({ ...base, action: 'preflight/record' }, bounded)
  if (result?.recorded !== true) throw Error('workspace_preflight_exchange_unconfirmed')
}

function validProof(proof, expected, now = Date.now()) {
  const checked = Date.parse(proof?.checkedAt)
  return Boolean(proof && proof.fixture === SYNTHETIC && matches(proof, expected) &&
    ID.test(proof.nonce) && proof.peer === expected.peer && proof.pid === expected.pid &&
    proof.requestCreateReadDelete === true && proof.responseReadDelete === true && validTime(proof.checkedAt) &&
    checked >= Date.parse(expected.bootedAt) && checked <= now && now - checked < MAX_PREPARATION_MS)
}

function startProbeWatcher({ link, marker, bootedAt, pid }) {
  let busy = false, attempted = null, attempts = 0
  const timer = setInterval(async () => {
    if (busy) return
    try {
      if (marker.current() !== null) return
      const channel = link(), ready = channel.readiness()
      if (ready?.mode !== 'standby' || ready.preparation?.bootedAt !== bootedAt) return
      if (attempted !== ready.peer) { attempted = ready.peer; attempts = 0 }
      if (attempts >= 3) return
      attempts++
      busy = true
      await serviceProbe(channel, { bootedAt, pid })
      attempts = 3
    } catch {
      // Missing files and startup races cannot create a proof. The Owner can
      // restart a failed standby to obtain a new peer and fresh evidence.
    } finally { busy = false }
  }, 750)
  timer.unref()
  return () => clearInterval(timer)
}

module.exports = { binding, validProof, workerProbe, serviceProbe, startProbeWatcher, MAX_PREPARATION_MS }

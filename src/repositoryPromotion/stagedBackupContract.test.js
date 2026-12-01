'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { verifyStages } = require('./stagedBackupContract')

const binding = { commit: 'a'.repeat(40), tree: 'b'.repeat(40), launcherSha256: 'c'.repeat(64), attempt: 'fixture',
  service: { name: 'AromaXiangXiangBackend', bootCommit: 'd'.repeat(40) } }
const base = Date.parse('2026-01-01T12:00:00Z')
const now = base + 630000
const time = ms => new Date(ms).toISOString()
function build(edit = () => {}) {
  const state = ['SEALED', 'RESTORED', 'VERIFIED']
  const bytes = []
  for (const [index, stage] of ['capture', 'restore', 'independent'].entries()) {
    const startedAt = base + index * 210000
    const record = { binding: structuredClone(binding), stage, previousSha256: index ? createHash('sha256').update(bytes.at(-1)).digest('hex') : null,
      worker: { state: 'SUCCEEDED', deadlineMs: 240000, exitCode: 0, elapsedMs: 190000,
        startedAt: time(startedAt), completedAt: time(startedAt + 190000) },
      proof: { state: state[index], snapshotSha256: 'e'.repeat(64), manifestSha256: 'f'.repeat(64), files: 131187,
        originalExpiresAt: time(base + 86400000), tableSha256: Object.fromEntries(['access_audit', 'audit', 'principals', 'records'].map(k => [k, 'b'.repeat(64)])) } }
    edit(stage, record)
    bytes.push(Buffer.from(JSON.stringify(record)))
  }
  return bytes
}

test('three separately bounded successful stages can bind the same capture without extending its expiry', () => {
  assert.equal(verifyStages(binding, build(), now).files, 131187)
})

test('rejects relabelled timeout, changed candidate, changed expiry, and counts without the four full-table hashes', () => {
  for (const [stage, change, expected] of [
    ['capture', x => { x.worker.state = 'TIMEOUT' }, /staged_deadline/],
    ['restore', x => { x.binding.commit = '9'.repeat(40) }, /staged_candidate_changed/],
    ['independent', x => { x.previousSha256 = '1'.repeat(64) }, /staged_evidence_chain_changed/],
    ['capture', x => { x.proof.originalExpiresAt = time(base + 86400001) }, /staged_original_expiry_unconfirmed/],
    ['independent', x => { delete x.proof.tableSha256.audit }, /staged_table_content_unconfirmed/],
  ]) assert.throws(() => verifyStages(binding, build((name, value) => { if (name === stage) change(value) }), now), expected)
})

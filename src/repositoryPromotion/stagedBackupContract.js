'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const DEADLINE_MS = 240000
const VALIDITY_MS = 86400000
const SHA = /^[a-f0-9]{40}$/
const HASH = /^[a-f0-9]{64}$/
const TABLES = ['access_audit', 'audit', 'principals', 'records']
const stages = ['capture', 'restore', 'independent']
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// Checks sealed native receipts. This contract has no ability to approve a run,
// publish a readiness ID or substitute for the existing promotion validator.
function verifyStages(binding, raw, now = Date.now()) {
  assert.ok(SHA.test(binding?.commit) && SHA.test(binding.tree) &&
    HASH.test(binding.launcherSha256) && typeof binding.attempt === 'string' &&
    binding.service?.name === 'AromaXiangXiangBackend' && SHA.test(binding.service.bootCommit), 'staged_identity_invalid')
  assert.equal(raw.length, stages.length, 'staged_proof_missing')
  const records = raw.map(bytes => JSON.parse(bytes))
  for (const [index, receipt] of records.entries()) {
    const { state, deadlineMs, exitCode, elapsedMs, startedAt, completedAt } = receipt.worker
    assert.deepEqual(receipt.binding, binding, 'staged_candidate_changed')
    assert.equal(receipt.stage, stages[index], 'staged_evidence_order')
    assert.equal(receipt.previousSha256, index ? digest(raw[index - 1]) : null, 'staged_evidence_chain_changed')
    const started = Date.parse(startedAt), completed = Date.parse(completedAt)
    assert.ok(state === 'SUCCEEDED' && exitCode === 0 && deadlineMs === DEADLINE_MS &&
      Number.isSafeInteger(elapsedMs) && elapsedMs > 0 && elapsedMs <= deadlineMs &&
      Number.isFinite(started) && completed > started && completed - started <= deadlineMs && completed <= now,
    'staged_deadline_or_outcome_unconfirmed')
    if (index) assert.ok(started >= Date.parse(records[index - 1].worker.completedAt), 'staged_evidence_order')
  }
  const [capture, restore, independent] = records
  const { snapshotSha256, manifestSha256, files } = capture.proof
  const expiry = Date.parse(capture.proof.originalExpiresAt)
  assert.ok(expiry > now && expiry <= Date.parse(capture.worker.startedAt) + VALIDITY_MS, 'staged_original_expiry_unconfirmed')
  assert.ok(HASH.test(snapshotSha256) && HASH.test(manifestSha256) && Number.isSafeInteger(files) && files > 0,
    'staged_integrity_unconfirmed')
  assert.ok(capture.proof.state === 'SEALED' && restore.proof.state === 'RESTORED' && restore.proof.files === files &&
    independent.proof.state === 'VERIFIED' && independent.proof.files === files &&
    independent.proof.manifestSha256 === manifestSha256 && independent.proof.snapshotSha256 === snapshotSha256,
  'staged_integrity_unconfirmed')
  const hashes = independent.proof.tableSha256
  assert.ok(hashes && Object.keys(hashes).sort().join() === TABLES.join() && TABLES.every(table => HASH.test(hashes[table])),
    'staged_table_content_unconfirmed')
  return { commit: binding.commit, tree: binding.tree, snapshotSha256, manifestSha256, files, originalExpiresAt: capture.proof.originalExpiresAt }
}

module.exports = { verifyStages }

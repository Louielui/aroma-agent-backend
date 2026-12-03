'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createStore } = require('./store')
const { createUsageBudget } = require('./usageBudget')
const { profile } = require('./sealedRepositoryReview')

test('the exact sealed order requires a current subscription entitlement and a fresh native confirmation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-review-test-'))
  t.after(() => {
    assert.equal(path.dirname(dir), os.tmpdir())
    assert.ok(path.basename(dir).startsWith('sealed-review-test-'))
    fs.rmSync(dir, { force: true, recursive: true })
  })
  const store = createStore({ dir })
  const owner = { id: 'owner', role: 'owner' }
  const boot = 'a'.repeat(40)
  const now = Date.now()
  let entitlement = null
  const budget = createUsageBudget({
    store, profile, now: () => now, runtimeCommit: () => boot,
    evidenceDir: path.join(dir, 'evidence'), activationReady: () => true,
    reviewEntitlement: () => entitlement
  })
  assert.throws(() => budget.prepareReview(owner), /usage_binding_conflict/)
  entitlement = { boot, provider: 'claude.ai', extraUsageDisabled: true,
    checkedAt: now, expiresAt: now + 60000, accountSha256: 'c'.repeat(64), evidenceSha256: 'a'.repeat(64) }
  const ticket = budget.prepareReview(owner)
  const line = 'AUTHORIZE PR251 REVIEW ' + ticket.hash + ' ' + ticket.nonce
  await assert.rejects(budget.runApprovedReview(ticket, '', dir, () => assert.fail()), /approval_unavailable/)
  await assert.rejects(budget.runApprovedReview(ticket, line, dir, () => assert.fail()), /approval_unavailable/)
  assert.equal(store.get(profile.id), null)
})

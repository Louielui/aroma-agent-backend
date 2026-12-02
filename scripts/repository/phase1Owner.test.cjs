'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readDeploymentEvidence, readEvidence, verifyDeployment } = require('./phase1Owner.cjs')
const run = '0227fa61-4c33-4032-a616-91c527232898'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-receipt-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const parent = path.join(root, 'runs')
  fs.mkdirSync(parent)
  return { root, file: path.join(parent, run + '.json') }
}

test('large deployment receipt retains its complete parsed contents and original SHA-256', t => {
  const {root,file} = fixture(t)
  const value = { detail: '測'.repeat(850000), last: { check: 'complete' } }
  const bytes = Buffer.from(JSON.stringify(value) + '\n')
  fs.writeFileSync(file, bytes)
  assert.ok(bytes.length > 2000000)
  assert.deepEqual(readDeploymentEvidence(root, run), { data: value, digest: hash(bytes) })
  assert.throws(() => readEvidence(file), /phase1_evidence_invalid/)
})

test('deployment reader rejects over-limit, malformed, and non-UTF-8 receipts', t => {
  const {root,file} = fixture(t)
  for (const bytes of [
    Buffer.from(JSON.stringify('x'.repeat(4 * 1024 * 1024))),
    Buffer.from('{"partial":'),
    Buffer.from([0x22, 0xff, 0x22]),
  ]) {
    fs.writeFileSync(file, bytes)
    assert.throws(() => readDeploymentEvidence(root, run), /phase1_evidence_invalid/)
  }
})

test('wrong paths, non-files and hardlinks cannot supply deployment evidence', t => {
  const {root,file} = fixture(t)
  assert.throws(() => readDeploymentEvidence(root, '../../run.json'), /phase1_evidence_invalid/)
  fs.mkdirSync(file)
  assert.throws(() => readDeploymentEvidence(root, run), /phase1_evidence_invalid/)
  fs.rmdirSync(file)
  fs.writeFileSync(file+'-other', '{}')
  fs.linkSync(file+'-other', file)
  assert.throws(() => readDeploymentEvidence(root, run), /phase1_evidence_invalid/)
})

test('full change at the tail changes the fingerprint and cannot alter the boot check', t => {
  const {root,file} = fixture(t)
  const candidate = 'a'.repeat(40), boot = 'b'.repeat(40), tree = 'c'.repeat(40)
  const record = { id: run, state: 'complete', authorizationId: 'existing',
    approvalMaterial: {commit:candidate,tree}, committed:{commit:candidate,tree}, merge:{commit:boot},
    payload:'x'.repeat(2300000), runtime:{verified:true,bootCommit:boot} }
  fs.writeFileSync(file, JSON.stringify(record))
  const initial=readDeploymentEvidence(root,run)
  const expected={candidate,deployment:run,boot,tree}
  verifyDeployment(initial.data,expected)
  record.runtime.bootCommit='d'.repeat(40)
  fs.writeFileSync(file, JSON.stringify(record))
  const changed=readDeploymentEvidence(root,run)
  assert.notEqual(changed.digest,initial.digest)
  assert.throws(() => verifyDeployment(changed.data,expected), /phase1_deployment_unconfirmed/)
})


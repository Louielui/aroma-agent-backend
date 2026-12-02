'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { createStore } = require('../../src/actions/store')
const { promotionDirectory } = require('../../src/repositoryPromotion/paths')
const { command } = require('../../src/repositoryPromotion/repository')
const { health, createRuntime } = require('../../src/repositoryPromotion/runtime')
const { interactiveOwner } = require('./approvePromotion.cjs')
const { createPhase1Operation, OPERATIONS, SHA, ID } = require('../../src/repositoryPromotion/phase1Operation')
const { PILOT, PRODUCTION, workspaceControl, workspaceStamp } = require('../../src/localBrain/next/experimentControl')
const { openLink } = require('../../src/localBrain/next/workspaceLink')
const { validProof } = require('../../src/localBrain/next/workspacePreflight')

function argumentsOf([operation, candidate, deployment, ...extra]) {
  if (extra.length || !OPERATIONS.includes(operation) || !SHA.test(candidate) || !ID.test(deployment)) {
    throw Error('invalid_phase1_operation')
  }
  return { operation, candidate, deployment }
}

function readEvidence(file, maxBytes = 2000000) {
  const identity = stat => stat.isFile() && stat.nlink === 1n &&
    stat.size > 0n && stat.size <= BigInt(maxBytes)
  const same = (before, after) => identity(after) &&
    ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(field => before[field] === after[field])
  const staysAtPath = () => fs.realpathSync(file).toLowerCase() === path.resolve(file).toLowerCase()
  const invalid = () => Error('phase1_evidence_invalid')
  let fd
  try {
    const before = fs.lstatSync(file, { bigint: true })
    if (!identity(before) || !staysAtPath()) throw invalid()
    fd = fs.openSync(file, fs.constants.O_RDONLY)
    if (!same(before, fs.fstatSync(fd, { bigint: true }))) throw invalid()

    // Allocate only the validated length. Recheck the handle and its name
    // before parsing so growth, replacement and partial reads fail closed.
    const bytes = Buffer.alloc(Number(before.size))
    for (let at = 0; at < bytes.length;) {
      const received = fs.readSync(fd, bytes, at, bytes.length - at, at)
      if (!received) throw invalid()
      at += received
    }
    if (!same(before, fs.fstatSync(fd, { bigint: true })) ||
        !same(before, fs.lstatSync(file, { bigint: true })) || !staysAtPath()) throw invalid()
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return { data, digest: createHash('sha256').update(bytes).digest('hex') }
  } catch {
    throw invalid()
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function readDeploymentEvidence(artifacts, deployment) {
  if (!ID.test(deployment)) throw Error('phase1_evidence_invalid')
  return readEvidence(path.join(artifacts, 'runs', deployment + '.json'), 4 * 1024 * 1024)
}


function verifyDeployment(row, { candidate, deployment, boot, tree }) {
  if (!SHA.test(boot) || !SHA.test(tree) || row.id !== deployment || row.state !== 'complete' || !row.authorizationId ||
      row.approvalMaterial?.commit !== candidate || row.committed?.commit !== candidate ||
      row.committed?.tree !== tree || row.approvalMaterial?.tree !== tree ||
      row.merge?.commit !== boot || row.runtime?.verified !== true || row.runtime.bootCommit !== boot) {
    throw Error('phase1_deployment_unconfirmed')
  }
}

function shutdownState(row, scope, before) {
  const boot = row.merge?.commit, tree = row.committed?.tree
  verifyDeployment(row, { ...scope, boot, tree })
  if (before === null && scope.operation === 'disable') throw Error('phase1_disable_state')
  if (before !== null && before !== boot) throw Error('phase1_marker_owner_mismatch')
  return { boot, tree, before }
}

function verifyControlSource(root, tree, overlays = []) {
  if (command(root, ['rev-parse', 'HEAD^{tree}']) !== tree) throw Error('phase1_control_source_drift')
  const status = command(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { buffer: true })
  if (!status.length) return
  // Runtime publication already preserved this one workstation-local launcher.
  // Bind the exact bytes from the original release rather than ignoring a path.
  const name = 'scripts/launcher/xiangxiang-body.ps1'
  const entry = Array.isArray(overlays) && overlays.find(item => item.path === name && item.deleted === false)
  if (!entry || !status.equals(Buffer.from(' M ' + name + '\0'))) throw Error('phase1_control_source_drift')
  const file = path.join(root, name), info = fs.lstatSync(file)
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024 ||
      fs.realpathSync(file).toLowerCase() !== file.toLowerCase() ||
      createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== entry.sha256) {
    throw Error('phase1_control_source_drift')
  }
}

function liveToken() {
  try {
    const result = execFileSync('C:/Program Files/PowerShell/7/pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-File', path.join(__dirname, 'ownerWorkspaceToken.ps1'), '-Mode', 'Inspect'],
    { timeout: 22000, maxBuffer: 16000, windowsHide: true, encoding: 'utf8' })
    const value = JSON.parse(result)
    if (value.verified !== true || value.logonSid !== 'S-1-5-19' ||
        value.serviceSid !== 'S-1-5-80-949002174-267234052-1105664803-670341952-899816923' ||
        !Number.isSafeInteger(value.nodePid) || !Number.isSafeInteger(value.servicePid) ||
        !/^\d{15,20}$/.test(value.created)) throw Error()
    return value
  } catch { throw Error('phase1_service_proof_unconfirmed') }
}

const channelFor = boot => openLink(path.join(PILOT, 'spool'), boot, { protectedHeartbeats: true })
const ownerState = 'C:/Users/louis/AppData/Local/XiangxiangOwnerWorkspace'
const ownerEvidence = path.join(ownerState, 'evidence')
const companionLock = path.join(ownerState, 'workspace-owner.lock')

async function main() {
  const scope = argumentsOf(process.argv.slice(2))
  if (!interactiveOwner()) throw Error('interactive_owner_terminal_required')
  const artifacts = promotionDirectory(), marker = workspaceControl()
  const store = createStore({ dir: path.join(artifacts, 'phase1-actions') })
  const runtime = createRuntime({ repository: { runtimeRoot: PRODUCTION } })
  const root = path.resolve(__dirname, '../..')
  const lock = path.join(artifacts, 'promotion.lock')
  let locked = false

  async function inspect({ operation, deployment, candidate }) {
    const row = readDeploymentEvidence(artifacts, deployment)
    const before = marker.current()
    if (operation !== 'enable') {
      const prior = shutdownState(row.data, { operation, deployment, candidate }, before?.split(' ')[0] ?? null)
      verifyControlSource(root, prior.tree, row.data.approvalMaterial.overlays)
      let peer = null
      try { peer = channelFor(prior.boot).readiness()?.peer ?? null } catch {}
      return { ...prior, before, peer, deploymentHash: row.digest }
    }
    const boot = command(PRODUCTION, ['rev-parse', 'HEAD'])
    const tree = command(PRODUCTION, ['rev-parse', 'HEAD^{tree}'])
    verifyDeployment(row.data, { candidate, deployment, boot, tree })
    verifyControlSource(root, tree, row.data.approvalMaterial.overlays)
    const live = await health('http://127.0.0.1:8090/health')
    if (live.bootCommit !== boot) throw Error('phase1_source_drift')
    const stamp = workspaceStamp(boot, live.bootedAt)
    if (before !== null || (await runtime.idle()).state !== 'idle_verified') throw Error('phase1_enable_state')
    const ready = channelFor(boot).readiness()
    if (ready?.mode !== 'standby' || ready.preparation?.deployment !== deployment ||
        ready.preparation?.receiptSha256 !== row.digest || ready.preparation?.bootedAt !== live.bootedAt) {
      throw Error('phase1_worker_not_ready')
    }
    const token = liveToken()
    if (token.boot !== boot || token.bootedAt !== live.bootedAt) throw Error('phase1_service_proof_unconfirmed')
    const current = channelFor(boot).readiness()
    if (current?.peer !== ready.peer || current.mode !== 'standby') throw Error('phase1_worker_not_ready')
    const proof = readEvidence(path.join(ownerEvidence, 'preflight-' + ready.peer + '.json'), 4096)
    if (!validProof(proof.data, { deployment, receiptSha256: row.digest, bootedAt: live.bootedAt,
      peer: ready.peer, pid: token.nodePid })) throw Error('phase1_service_proof_unconfirmed')
    return { boot, bootedAt: live.bootedAt, stamp, tree, before, peer: ready.peer, token, deploymentHash: row.digest,
      serviceProofHash: proof.digest }
  }

  async function apply({ operation }, state, guard) {
    if (!locked) throw Error('phase1_lock_required')
    guard()
    if (operation === 'enable') {
      const fresh = channelFor(state.boot).readiness()
      if (fresh?.peer !== state.peer || fresh.mode !== 'standby') throw Error('phase1_worker_not_ready')
      marker.set(state.before, state.stamp)
      return { complete: marker.current() === state.stamp, enabled: true }
    }
    const requestedAt = Date.now()
    marker.set(state.before, null)
    if (!state.peer) return { complete: !fs.existsSync(companionLock), enabled: false, unloaded: null }
    const stopFile = path.join(ownerEvidence, 'stopped-' + state.peer + '.json')
    while (Date.now() < requestedAt + 60000) {
      guard()
      if (fs.existsSync(stopFile)) {
        const { data } = readEvidence(stopFile, 4096)
        const stopped = Date.parse(data.stoppedAt)
        if (data.peer === state.peer && data.boot === state.boot && data.unloaded === true &&
            data.bootedAt === state.before?.split(' ')[1] && stopped >= requestedAt && stopped <= Date.now()) {
          if (!fs.existsSync(companionLock) && channelFor(state.boot).readiness()?.peer !== state.peer) {
            return { complete: marker.current() === null, enabled: false, unloaded: true }
          }
        } else break
      }
      await delay(200)
    }
    return { complete: false, enabled: false, unloaded: null }
  }

  const pending = await createPhase1Operation({ store, inspect, apply }).prepare(scope)
  console.log(JSON.stringify({ ...pending.material, fingerprint: pending.fingerprint,
    scope: scope.operation === 'enable'
      ? 'Enable only the Owner workspace for the verified service boot and prepared companion.'
      : 'Disable only the Owner workspace and verify its companion released the inference engine.',
    existingDefault: 'local:qwen3.5:9b' }, null, 2))
  const prompt = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stdout })
  let answer
  try { answer = await prompt.question('Type ' + pending.challenge + ' to continue: ') }
  finally { prompt.close() }
  if (answer !== pending.challenge) throw Error('owner_declined')
  let fd
  try {
    try { fd = fs.openSync(lock, 'wx') } catch { throw Error('promotion_lock_requires_inspection') }
    locked = true
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, operation: 'phase1' }))
    const result = await pending.confirm(answer)
    console.log(JSON.stringify(result))
    if (!result.complete) process.exitCode = 1
  } finally {
    if (locked) { fs.closeSync(fd); fs.unlinkSync(lock) }
  }
}

if (require.main === module) main().catch(error => {
  console.error(/^[a-z_]+$/.test(error.message) ? error.message : 'phase1_entry_unavailable')
  process.exitCode = 1
})
module.exports = { argumentsOf, readEvidence, readDeploymentEvidence, verifyDeployment, verifyControlSource, shutdownState }

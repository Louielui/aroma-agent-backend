'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomBytes, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { createInterface } = require('node:readline/promises')
const { DatabaseSync } = require('node:sqlite')
const { workspaceControl, workspaceStamp, PILOT, PRODUCTION, directory } = require('../../src/localBrain/next/experimentControl')
const { openLink } = require('../../src/localBrain/next/workspaceLink')
const { createWorkspaceRuntime } = require('../../src/localBrain/next/workspaceRuntime')
const { binding } = require('../../src/localBrain/next/workspacePreflight')
const { runWorkspaceCompanion } = require('../../src/localBrain/next/workspaceCompanion')
const { readEvidence, readDeploymentEvidence, verifyDeployment } = require('../repository/phase1Owner.cjs')
const { SHA, ID } = require('../../src/repositoryPromotion/phase1Operation')
const { health } = require('../../src/repositoryPromotion/runtime')
const { command } = require('../../src/repositoryPromotion/repository')
const { promotionDirectory } = require('../../src/repositoryPromotion/paths')

const { checkedAssets, assetManifest } = require('./workspaceAssets.cjs')
const ROOT = 'C:/Aroma/local-brain-runtime/owner-workspace-v2/assets'
const OWNER = 'C:/Users/louis'
const HERE = path.resolve(__dirname, '../..')

function privateState(root) {
  directory(root)
  const check = `
    $ErrorActionPreference='Stop'
    $acl=Get-Acl -LiteralPath $env:XIANGXIANG_WORKSPACE_STATE
    $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $known=@($owner,'S-1-5-18','S-1-5-32-544')
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner) { exit 1 }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $known) { exit 1 }
    }
  `
  try {
    execFileSync('C:/Program Files/PowerShell/7/pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', check],
      { timeout: 7000, windowsHide: true, stdio: 'ignore', env: { ...process.env, XIANGXIANG_WORKSPACE_STATE: root } })
  } catch { throw Error('workspace_owner_state_permissions_unconfirmed') }
}

async function nativeReview(work, signal, isActive) {
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    while (!signal.aborted) {
      const line = await input.question('Owner workspace > ', { signal })
      if (line === 'STOP') return
      const match = /^REVIEW ([a-f0-9-]{36}) ([a-f0-9]{64})$/.exec(line)
      if (!match) continue
      try {
        const plan = work.inspectApproval({ id: match[1], digest: match[2] })
        console.log(JSON.stringify(plan, null, 2))
        const challenge = (plan.mode === 'NATIVE_CREATE' ? 'CREATE ' : 'RUN LOCAL ') + randomBytes(16).toString('hex')
        const budget = Math.min(plan.expiresAt - Date.now(), 120000)
        if (budget <= 0) throw Error('work_approval_expired_or_changed')
        const answer = await input.question('Type ' + challenge + ' to confirm: ', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(budget)]),
        })
        signal.throwIfAborted()
        if (answer !== challenge || !isActive()) throw Error('confirmation_did_not_match')
        console.log(JSON.stringify(work.approve({ id: match[1], digest: match[2] })))
      } catch (error) {
        console.error(/^[a-z_]{1,80}$/.test(error.message) ? error.message : 'work_approval_unconfirmed')
      }
    }
  } finally { input.close() }
}

function recoveryAction(verb, current, stamp) {
  if (verb === 'resume') {
    if (current === stamp) return 'start'
    if (current === null) return 'prepare'
    throw Error('workspace_stale_activation_requires_native_recovery')
  }
  return verb
}

function readResumeTicket(file) {
  const { data } = readEvidence(file, 1024)
  if (!data || Object.keys(data).sort().join() !== 'candidate,deployment,receiptSha256' ||
      !SHA.test(data.candidate) || !ID.test(data.deployment) || !/^[a-f0-9]{64}$/.test(data.receiptSha256)) {
    throw Error('workspace_resume_ticket_invalid')
  }
  return data
}

function saveResumeTicket(file, value) {
  if (fs.existsSync(file) && JSON.stringify(readResumeTicket(file)) === JSON.stringify(value)) return
  const temporary = file + '-' + randomUUID() + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx' })
  try { fs.renameSync(temporary, file) }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
}

async function main([verb, ...args]) {
  if (process.platform !== 'win32' || !process.stdin.isTTY || !process.stdout.isTTY ||
      path.resolve(os.userInfo().homedir).toLowerCase() !== path.resolve(OWNER).toLowerCase()) throw Error('native_owner_terminal_required')
  if (!((verb === 'start' && args.length === 0) || (['prepare', 'resume'].includes(verb) && args.length === 2) ||
      (verb === 'resume' && args.length === 0))) {
    throw Error('workspace_command_invalid')
  }
  const state = path.join(OWNER, 'AppData', 'Local', 'XiangxiangOwnerWorkspace')
  const shaOfBoot = require('../../src/governance/bootCommit').BOOT_COMMIT
  const live = await health('http://127.0.0.1:8090/health')
  if (live.bootCommit !== shaOfBoot || command(PRODUCTION, ['rev-parse', 'HEAD']) !== shaOfBoot) {
    throw Error('workspace_preflight_binding_invalid')
  }
  const stamp = workspaceStamp(shaOfBoot, live.bootedAt)
  const marker = workspaceControl()
  const isActive = () => { try { return marker.current() === stamp } catch { return false } }
  const spool = path.join(PILOT, 'spool')
  privateState(state)
  const resumeFile = path.join(state, 'resume.json')
  const saved = verb === 'resume' && !args.length ? readResumeTicket(resumeFile) : null
  const [candidate, deployment] = saved ? [saved.candidate, saved.deployment] : args
  let resumeTicket
  let preparation = null
  if (verb !== 'start') {
    const row = readDeploymentEvidence(promotionDirectory(), deployment)
    const tree = command(PRODUCTION, ['rev-parse', 'HEAD^{tree}'])
    verifyDeployment(row.data, { candidate, deployment, boot: shaOfBoot, tree })
    if (saved && saved.receiptSha256 !== row.digest) throw Error('workspace_resume_receipt_changed')
    resumeTicket = { candidate, deployment, receiptSha256: row.digest }
    preparation = binding({ deployment, receiptSha256: row.digest, bootedAt: live.bootedAt })
  }
  const current = marker.current()
  if (verb === 'resume' && current !== null && current !== stamp) {
    console.error('From the native Owner administrator terminal: node "' +
      path.join(HERE, 'scripts', 'repository', 'phase1Owner.cjs') + '" recover ' + candidate + ' ' + deployment)
  }
  const selected = recoveryAction(verb, current, stamp)
  if (selected === 'start') preparation = null
  if (selected === 'start' && !isActive()) throw Error('workspace_disabled')
  if (selected === 'prepare' && marker.current() !== null) throw Error('workspace_preflight_not_permitted')

  checkedAssets(ROOT, assetManifest())
  for (const folder of [path.join(state, 'state'), path.join(state, 'evidence')]) {
    fs.mkdirSync(folder, { recursive: true })
    directory(folder)
  }
  heartbeatAcl()
  if (verb === 'resume' && args.length) saveResumeTicket(resumeFile, resumeTicket)
  const abort = new AbortController()
  const link = openLink(spool, shaOfBoot, { protectedHeartbeats: true })
  const evidence = path.join(state, 'evidence')
  const stop = () => abort.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  async function openRuntime(active) {
    if (!active()) throw Error('workspace_disabled')
    process.env.XIANGXIANG_WORKSPACE_SOURCE = HERE
    process.env.XIANGXIANG_WORKSPACE_STATE = state
    const load = name => require(path.join(ROOT, name))
    const dbFile = path.join(state, 'state', 'owner-chats.sqlite')
    if (fs.existsSync(dbFile) && (fs.lstatSync(dbFile).nlink !== 1 || fs.realpathSync(dbFile).toLowerCase() !== dbFile.toLowerCase())) {
      throw Error('workspace_database_redirected')
    }
    let memory, inference, work, db, terminal
    async function close() {
      try {
        work?.stop()
        await terminal
        await inference?.close()
      } finally { try { db?.close() } finally { memory?.close() } }
    }
    try {
      memory = load('memory.cjs').openMemory(path.join(state, 'state', 'experience'))
      inference = load('inference.cjs').openInference({ idleMs: 900000 })
      work = load('work-service.cjs').openWork({ root: state, inference, memory, command: (id, digest) => 'REVIEW ' + id + ' ' + digest })
      db = new DatabaseSync(dbFile)
      const handle = createWorkspaceRuntime({ db, inference, work, buildMessages: load('conversation.cjs').buildMessages })
      console.log('Owner workspace companion active for ' + shaOfBoot)
      terminal = nativeReview(work, abort.signal, active).catch(error => {
        if (!abort.signal.aborted) console.error('workspace_native_terminal_stopped')
      }).finally(stop)
      return { handle, close }
    } catch (error) { stop(); await close(); throw error }
  }
  try {
    if (preparation) {
      console.log('Owner workspace standby. Only the synthetic channel probe is available. Ctrl+C stops standby.')
      if (verb === 'resume') console.log('From the native Owner administrator terminal: node "' +
        path.join(HERE, 'scripts', 'repository', 'phase1Owner.cjs') + '" enable ' + candidate + ' ' + deployment)
    }
    await runWorkspaceCompanion({ link, marker, stamp, preparation, openRuntime, abort,
      lockPath: path.join(state, 'workspace-owner.lock'),
      async confirmBoot() {
        const current = await health('http://127.0.0.1:8090/health')
        return current.bootCommit === shaOfBoot && current.bootedAt === live.bootedAt
      },
      saveProof: (peer, proof) => fs.writeFileSync(path.join(evidence, 'preflight-' + peer + '.json'),
        JSON.stringify(proof) + '\n', { flag: 'wx' }),
      onStopped: peer => fs.writeFileSync(path.join(evidence, 'stopped-' + peer + '.json'),
        JSON.stringify({ peer, boot: shaOfBoot, bootedAt: live.bootedAt, unloaded: true, stoppedAt: new Date().toISOString() }) + '\n',
        { flag: 'wx' })
    })
  } finally {
    stop()
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

function heartbeatAcl() {
  try {
    execFileSync('C:/Program Files/PowerShell/7/pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
      path.join(__dirname, 'workspaceHeartbeatAcl.ps1'), '-Mode', 'Provision'],
    { timeout: 12000, windowsHide: true, stdio: 'ignore' })
  } catch { throw Error('workspace_heartbeat_acl_unconfirmed') }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(/^[a-z_]{1,80}$/.test(error.message) ? error.message : 'workspace_companion_stopped')
  process.exitCode = 1
})

module.exports = { checkedAssets, recoveryAction, readResumeTicket, saveResumeTicket, nativeReview }

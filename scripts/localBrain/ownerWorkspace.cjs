'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomBytes, createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { createInterface } = require('node:readline/promises')
const { DatabaseSync } = require('node:sqlite')
const { control, PILOT, directory } = require('../../src/localBrain/next/experimentControl')
const { openLink } = require('../../src/localBrain/next/workspaceLink')
const { createWorkspaceRuntime } = require('../../src/localBrain/next/workspaceRuntime')

const ROOT = 'C:/Aroma/local-brain-runtime/owner-workspace-v1/assets'
const OWNER = 'C:/Users/louis'
const HERE = path.resolve(__dirname, '../..')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function checkedAssets(root, manifest) {
  directory(root)
  function inventory(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const file = path.join(dir, entry.name)
      const stat = fs.lstatSync(file)
      if (entry.isSymbolicLink() || fs.realpathSync(file).toLowerCase() !== file.toLowerCase()) throw Error('workspace_asset_redirected')
      if (stat.isDirectory()) return inventory(file)
      if (!stat.isFile() || stat.nlink !== 1) throw Error('workspace_asset_redirected')
      return [path.relative(root, file).replaceAll('\\', '/')]
    })
  }
  const found = inventory(path.resolve(root)).sort()
  if (JSON.stringify(found) !== JSON.stringify(manifest.map(entry => entry.path))) throw Error('workspace_asset_inventory_changed')
  for (const entry of manifest) {
    const bytes = fs.readFileSync(path.join(root, entry.path))
    if (entry.bytes !== bytes.length || entry.sha256 !== sha(bytes)) throw Error('workspace_asset_hash_changed')
  }
}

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

async function main([verb, ...args]) {
  if (process.platform !== 'win32' || !process.stdin.isTTY || !process.stdout.isTTY ||
      path.resolve(os.userInfo().homedir).toLowerCase() !== path.resolve(OWNER).toLowerCase()) throw Error('native_owner_terminal_required')
  const state = path.join(OWNER, 'AppData', 'Local', 'XiangxiangOwnerWorkspace')
  const shaOfBoot = require('../../src/governance/bootCommit').BOOT_COMMIT
  const marker = control(PILOT)
  const isActive = () => { try { return Boolean(shaOfBoot) && marker.current() === shaOfBoot } catch { return false } }
  if (!isActive()) throw Error('workspace_disabled')
  const manifest = require('./ownerWorkspaceAssets.json')
  checkedAssets(ROOT, manifest)
  privateState(state)
  process.env.XIANGXIANG_WORKSPACE_SOURCE = HERE
  process.env.XIANGXIANG_WORKSPACE_STATE = state
  if (verb !== 'start' || args.length) throw Error('workspace_command_invalid')
  for (const folder of [state, path.join(state, 'state'), path.join(state, 'evidence')]) {
    fs.mkdirSync(folder, { recursive: true })
    directory(folder)
  }
  const abort = new AbortController()
  const link = openLink(path.join(PILOT, 'spool'), shaOfBoot)
  const load = name => require(path.join(ROOT, name))
  const memory = load('memory.cjs').openMemory(path.join(state, 'state', 'experience'))
  const inference = load('inference.cjs').openInference({ idleMs: 900000 })
  const work = load('work-service.cjs').openWork({ root: state, inference, memory,
    command: (id, digest) => `REVIEW ${id} ${digest}` })
  const dbFile = path.join(state, 'state', 'owner-chats.sqlite')
  if (fs.existsSync(dbFile) && (fs.lstatSync(dbFile).nlink !== 1 || fs.realpathSync(dbFile).toLowerCase() !== dbFile.toLowerCase())) {
    throw Error('workspace_database_redirected')
  }
  const db = new DatabaseSync(dbFile)
  const runtime = createWorkspaceRuntime({ db, inference, work, buildMessages: load('conversation.cjs').buildMessages })
  const stop = () => { abort.abort(); work.stop() }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const monitor = setInterval(() => { if (!isActive()) stop() }, 500)
  try {
    console.log('Owner workspace companion active for ' + shaOfBoot)
    const terminal = nativeReview(work, abort.signal, isActive).catch(error => { if (!abort.signal.aborted) throw error }).finally(stop)
    const relay = link.serve(runtime, abort).finally(stop)
    const completed = await Promise.allSettled([terminal, relay])
    const failed = completed.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  } finally {
    stop()
    clearInterval(monitor)
    try { await inference.close() } finally { db.close(); memory.close() }
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(/^[a-z_]{1,80}$/.test(error.message) ? error.message : 'workspace_companion_stopped')
  process.exitCode = 1
})

module.exports = { checkedAssets }

'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { resolveDataDir } = require('../store/dataDir')
const { safeDiagnostic } = require('./backupDiagnostics')
function createBackupScheduler ({ backup, dir = path.join(resolveDataDir(), 'memory-capture'), clock = () => Date.now() }) {
  const file = path.join(dir, 'backup-state.json')
  let busy = false; let timer; let running = false
  function read () {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid state')
      return value
    }
    catch (e) { return e.code === 'ENOENT' ? {} : { state: 'failed', reason: 'backup_state_unavailable' } }
  }
  const knownTrigger = value => ['scheduled', 'manual'].includes(value) ? value : null
  const status = () => {
    const state = read()
    const orphan = state.state === 'running' && !busy
    const ownerAlert = orphan ? 'dispatch_uncertain' : state.ownerAlert || (
      state.state === 'failed' ? state.reason || 'backup_unavailable' : null)
    const goodAt = Date.parse(state.lastSucceededAt)
    return { state: 'not_started', lastSucceededAt: null, lastAttemptAt: null,
      nextAt: null, reason: null, path: null, sha256: null, filesRestored: null, ...state,
      ...(orphan ? {state:'failed',reason:'dispatch_uncertain'} : {}),
      ownerAlert, recoveryPointStale: !Number.isFinite(goodAt) || clock() - goodAt > 86400000,
      trigger: knownTrigger(state.trigger), lastSucceededTrigger: knownTrigger(state.lastSucceededTrigger), busy, intervalHours: 24 }
  }
  function save (value) {
    fs.mkdirSync(dir, { recursive: true })
    const temporary = file + '.' + process.pid + '.tmp'
    const fd = fs.openSync(temporary, 'w', 0o600)
    try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(temporary, file)
  }
  async function perform (force = false) {
    if (busy) return
    const previous = read()
    if (previous.reason === 'backup_state_unavailable' || previous.dispatchUncertain || previous.state === 'running') return
    // An interrupted process cannot own an active job after the service restarts.
    if (!force && previous.state !== 'running' && Date.parse(previous.nextAt) > clock()) return
    const trigger = force ? 'manual' : 'scheduled'
    busy = true
    let dispatched = false
    try {
      save({ ...previous, state: 'running', trigger, lastSucceededTrigger: knownTrigger(previous.lastSucceededTrigger),
        lastAttemptAt: new Date(clock()).toISOString(), reason: null, diagnostic: null })
      dispatched = true
      const result = await backup()
      if (result?.state === 'backup_protection_blocked') {
        const known = new Set(['in_flight_or_uncertain', 'incident_requires_review', 'backoff', 'busy', 'unavailable',
          'disk_reserve', 'failed_capacity', 'destination_unverified', 'resource_unverified', 'protection_unavailable',
          'consumed', 'boot_changed', 'combined_pool_growth_limit', 'fmsc_growth_limit', 'available_ram_below_floor', 'disk_budget_unverified'])
        const reason = known.has(result.reason) ? result.reason : 'protection_unavailable'
        const seconds = Number.isInteger(result.retryAfterSeconds) && result.retryAfterSeconds >= 1 && result.retryAfterSeconds <= 7200 ? result.retryAfterSeconds : 300
        save({ ...previous, state: 'failed', trigger, lastCheckedAt: new Date(clock()).toISOString(),
          ...(result.workAttempted === true ? {lastAttemptAt: new Date(clock()).toISOString()} : {}),
          reason, ownerAlert: reason, nextAt: new Date(clock() + seconds * 1000).toISOString() })
        if (previous.ownerAlert !== reason) console.warn('[backup] Owner attention required:', reason)
        return
      }
      if (result?.restored?.state !== 'verified' || !/^[0-9a-f]{64}$/.test(result.restored.sha256 || '') ||
          typeof result.path !== 'string' || !path.isAbsolute(result.path) || result.recovery?.state !== 'verified' ||
          result.filesRestored?.state !== 'isolated_files_restored' || !Number.isSafeInteger(result.filesRestored.files) ||
          result.filesRestored.files < 0 || result.recovery.files !== result.filesRestored.files) throw Error('backup_proof_unconfirmed')
      save({ state: 'verified', trigger, lastSucceededTrigger: trigger, lastSucceededAt: new Date(clock()).toISOString(),
        lastAttemptAt: new Date(clock()).toISOString(), nextAt: new Date(clock() + 86400000).toISOString(),
        path: result.path, sha256: result.restored.sha256, filesRestored: result.filesRestored.files,
        reason: null, diagnostic: null })
    } catch (error) {
      // Failure to store 'running' means no dispatch. A transport timeout after dispatch has an unknown outcome.
      const uncertain = dispatched
      if (uncertain) console.warn('[backup] Owner attention required: dispatch_uncertain')
      try { save({ ...previous, state: 'failed', trigger, dispatchUncertain: uncertain, ownerAlert: uncertain ? 'dispatch_uncertain' : 'schedule_write_failed', lastSucceededTrigger: knownTrigger(previous.lastSucceededTrigger), lastAttemptAt: new Date(clock()).toISOString(),
        nextAt: new Date(clock() + 1800000).toISOString(), reason: error?.message === 'memory_backup_timeout' ? 'memory_backup_timeout' : 'backup_unavailable', diagnostic: safeDiagnostic(error?.backupDiagnostic) }) } catch (_) {}
    } finally { busy = false }
  }
  const tick = () => perform(false)
  const run = async () => { await perform(true); return status() }
  const loop = async () => { await tick(); if (running) { timer = setTimeout(loop, 60000); timer.unref() } }
  return { status, tick, run, start () { if (!running) { running = true; void loop() } }, stop () { running = false; clearTimeout(timer) } }
}
module.exports = { createBackupScheduler }

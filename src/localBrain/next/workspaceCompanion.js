'use strict'

const { randomUUID } = require('node:crypto')
const { isProbe } = require('./workspaceLink')
const { workerProbe, MAX_PREPARATION_MS } = require('./workspacePreflight')

async function runWorkspaceCompanion({ link, marker, stamp, preparation, saveProof, openRuntime, confirmBoot, onStopped,
  lockPath, abort, peer = randomUUID(), clock = Date.now, checkMs = 250 }) {
  const expiry = clock() + MAX_PREPARATION_MS
  let reachedActive = false, runtime, failure, checking = false
  const active = () => {
    try { return !abort.signal.aborted && marker.current() === stamp } catch { return false }
  }
  const probe = preparation && workerProbe({ binding: preparation, active, save: proof => saveProof(peer, proof), clock })
  const allow = frame => active() ? !isProbe(frame.action) :
    Boolean(!abort.signal.aborted && preparation && !reachedActive &&
      marker.current() === null && clock() < expiry && isProbe(frame.action))
  const stop = error => {
    if (error) failure ||= error
    abort.abort()
  }
  const close = async () => {
    stop()
    if (runtime) await (await runtime).close()
    if (reachedActive && !failure && onStopped) await onStopped(peer)
  }
  const timer = setInterval(() => {
    try {
      const current = marker.current()
      if (!active() && (reachedActive || !preparation || current !== null || clock() >= expiry)) stop()
    } catch (error) { stop(error) }
  }, checkMs)
  const witness = setInterval(async () => {
    if (checking || abort.signal.aborted || !confirmBoot) return
    checking = true
    try { if (!(await confirmBoot())) stop(Error('workspace_boot_changed')) }
    catch (error) { stop(error) }
    finally { checking = false }
  }, 4000)
  try {
    await link.serve(async (frame, signal, onProgress) => {
      if (isProbe(frame.action)) return probe(frame)
      if (!active()) throw Error('workspace_disabled')
      // This is reached only after the marker is set and the private worker
      // lock is held. Standby cannot load configuration, memory or models.
      reachedActive = true
      runtime ||= Promise.resolve(openRuntime(active))
      const opened = await runtime
      signal.throwIfAborted()
      if (!active()) throw Error('workspace_disabled')
      return opened.handle(frame, signal, onProgress)
    }, abort, { peer, allow, lockPath, onClose: close,
      heartbeat: () => {
        if (active()) { reachedActive = true; return { mode: 'active' } }
        return { mode: 'standby', ...(preparation ? { preparation } : {}) }
      } })
    if (failure) throw failure
  } finally {
    clearInterval(timer)
    clearInterval(witness)
    stop()
  }
}

module.exports = { runWorkspaceCompanion }

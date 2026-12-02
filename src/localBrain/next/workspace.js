'use strict'

const path = require('node:path')
const { createHash } = require('node:crypto')
const { PILOT, workspaceControl, workspaceStamp, formalSource } = require('./experimentControl')
const { openLink, isProbe } = require('./workspaceLink')
const { startProbeWatcher } = require('./workspacePreflight')
const { OWNER } = require('../../memory/governed')

function grounding(gateway) {
  return async (query, { references } = {}) => {
    if (!gateway) throw Error('workspace_memory_unavailable')
    const matches = await gateway.recall(OWNER, query, { scope: 'private:owner', ...(references?.length ? { references } : {}) })
    const hits = []
    for (const hit of matches) {
      if (hits.length === 4) break
      if (hit.scope !== 'private:owner' || typeof hit.provenance?.id !== 'string' ||
          typeof hit.text !== 'string' || !Number.isSafeInteger(hit.version)) continue
      const canonical = await gateway.get(OWNER, hit.id)
      if (!canonical || canonical.scope !== 'private:owner' || canonical.status !== 'active' || canonical.supersededBy ||
          canonical.version !== hit.version || canonical.source?.id !== hit.provenance.id ||
          canonical.details?.experienceEvidenceOnly || (canonical.expiresAt && Date.parse(canonical.expiresAt) <= Date.now()) ||
          !canonical.text.startsWith(hit.text)) continue
      hits.push({ id: hit.id, version: hit.version, text: hit.text.slice(0, 800),
        source: { id: hit.provenance.id, at: hit.provenance.at }, type: hit.type, confidence: canonical.confidence ?? null })
    }
    return hits
  }
}

function createWorkspaceAccess({ boot, bootedAt, marker, link, gateway }) {
  const active = () => {
    try { return Boolean(boot) && marker.current() === workspaceStamp(boot, bootedAt) } catch { return false }
  }
  return { active, recall: grounding(gateway), ready: () => {
    try { return active() && link().ready() } catch { return false }
  }, request(frame, signal, options) {
    if (!active() || isProbe(frame.action)) throw Error('workspace_disabled')
    // The formal route admits only the global Owner session. Keep this
    // principal's workspace stable when the browser session is renewed.
    const scope = createHash('sha256').update('owner-workspace-v1\nprivate:owner').digest('hex')
    return link().request({ ...frame, scope }, signal, options)
  } }
}

function configured(gateway) {
  if (!formalSource(path.resolve(__dirname, '../../..'))) return null
  const { BOOT_COMMIT: boot, BOOTED_AT: bootedAt } = require('../../governance/bootCommit')
  const marker = workspaceControl(PILOT)
  let channel
  const link = () => channel ||= openLink(path.join(PILOT, 'spool'), boot, { protectedHeartbeats: true })
  if (boot) startProbeWatcher({ link, marker, bootedAt, pid: process.pid })
  return createWorkspaceAccess({ boot, bootedAt, marker, link, gateway })
}

module.exports = { configured, grounding, createWorkspaceAccess }

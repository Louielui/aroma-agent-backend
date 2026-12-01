'use strict'

const path = require('node:path')
const { createHash } = require('node:crypto')
const { PILOT, control, formalSource } = require('./experimentControl')
const { openLink } = require('./workspaceLink')
const { OWNER } = require('../../memory/governed')

function grounding(gateway) {
  return async query => {
    if (!gateway) throw Error('workspace_memory_unavailable')
    const matches = await gateway.recall(OWNER, query, { scope: 'private:owner' })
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

function configured(gateway) {
  if (!formalSource(path.resolve(__dirname, '../../..'))) return null
  const sha = require('../../governance/bootCommit').BOOT_COMMIT
  const marker = control(PILOT)
  const active = () => {
    try { return Boolean(sha) && marker.current() === sha } catch { return false }
  }
  let link
  function current() {
    if (!active()) throw Error('workspace_disabled')
    return link ||= openLink(path.join(PILOT, 'spool'), sha)
  }
  return { active, recall: grounding(gateway), ready: () => {
    try { return Boolean(current().ready()) } catch { return false }
  }, request(frame, signal) {
    if (!active()) throw Error('workspace_disabled')
    // The formal route admits only the global Owner session. Keep that single
    // principal's workspace stable when the browser session is renewed.
    const scope = createHash('sha256').update('owner-workspace-v1\nprivate:owner').digest('hex')
    return current().request({ ...frame, scope }, signal)
  } }
}

module.exports = { configured, grounding }

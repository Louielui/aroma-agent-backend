'use strict'

/**
 * conversationStore.js — conversation history that survives a refresh.
 *
 * WHY IT EXISTS. The sidebar had 「開新對話」 and nothing to go back to: every conversation
 * lived in the page, so a refresh or a new chat discarded it. Only the last turns the
 * client happened to be holding existed at all.
 *
 * ── WHAT THIS IS, AND WHAT IT IS NOT ─────────────────────────────────────────
 * ONE JSON FILE PER CONVERSATION under <data>/conversations/, following store.js's data
 * directory and its AROMA_DATA_DIR override so every truth file lives together and is
 * gitignored by the same rule.
 *
 * It is READ + APPEND + DELETE, and only the UI path calls it. There is no update, no
 * rename, no partial write and no cross-conversation query, because nothing needs them —
 * a small closed surface is the whole security argument for a store that holds verbatim
 * conversation text.
 *
 * THIS IS NOT THE XIANGXIANG LAB ARCHIVE. The archive is a separate, append-only research
 * record living OUTSIDE the repo, under Owner decision A′, which deliberately DISCARDS the
 * assistant's words on any turn that used external read context. This file is the opposite
 * by necessity: it is what the Owner sees when he clicks a conversation, so it stores what
 * was actually on screen. The two must not be confused and neither reads the other.
 *
 * ── THE ID IS THE ATTACK SURFACE ─────────────────────────────────────────────
 * The conversation id is minted by the browser and arrives over HTTP, and it is used to
 * build a FILE PATH. So it is validated against a closed character class before it is
 * allowed near the filesystem — not sanitised, not escaped, REFUSED. `path.join` with
 * '../aroma-truth' would cheerfully walk out of the directory and overwrite the truth
 * store; nothing here gives it the chance.
 *
 * ── AND IT MAY NOT NARRATE WHAT IT HOLDS ─────────────────────────────────────
 * Every other log in this project carries counts and short enums only. This module holds
 * the Owner's conversations, so it logs NOTHING at all — not a title, not a preview, not a
 * length. An id and a count are all any caller may record about it.
 */

const fs = require('node:fs')
const { t } = require('../i18n/t')
const path = require('node:path')

/** Same data directory as store.js, same override, so the truth files live together. */
// ONE resolver for all four stores — see store/dataDir.js (backlog M-3).
const { resolveDataDir } = require('./dataDir')
const DATA_DIR = resolveDataDir()
const CONVERSATION_DIR_NAME = 'conversations'

/** The title is the first user message, trimmed. No model call: a title is not worth one. */
const TITLE_MAX = 30

/**
 * THE ONLY ID SHAPE THAT MAY BECOME A FILENAME.
 *
 * The page mints `crypto.randomUUID()`, with a dated fallback for older engines, so this
 * accepts lowercase hex, digits and hyphens and nothing else — no dot, no slash, no
 * backslash, no colon, no drive letter. '..' cannot be spelled without a dot, so traversal
 * is not merely blocked, it is unrepresentable.
 */
const ID_RE = /^[a-z0-9][a-z0-9-]{7,63}$/

function isValidId (id) {
  return typeof id === 'string' && ID_RE.test(id)
}

function titleFrom (text) {
  // ⛔ `raw`, not `t` — `t` is the resolver, called on the next line.
  const raw = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  if (!raw) return t('store.newConversation')
  return raw.length > TITLE_MAX ? raw.slice(0, TITLE_MAX) + '…' : raw
}

/**
 * @param {{ dataDir?: string }} options — dataDir is injected by tests so no test ever
 *   writes into the real data directory.
 */
function createConversationStore (options = {}) {
  const baseDir = options.dataDir || DATA_DIR
  const dir = path.join(baseDir, CONVERSATION_DIR_NAME)

  const fileFor = (id) => path.join(dir, id + '.json')

  /**
   * @param {boolean} strict — whether an UNREADABLE file is an error or merely skipped.
   *
   * This used to be one lenient path: any failure returned null, so a file that could not
   * be read was reported as a file that does not exist. The route turned that into a 404
   * and the sidebar into a permanently blank pane, with nothing anywhere saying a read had
   * failed — measured at 13 false absences in 9,315 reads while a writer was appending.
   *
   * MISSING and UNREADABLE are different answers, and the right answer depends on the
   * question: `get` is a request for one named conversation, so it must be loud; `list` is
   * a directory scan, where one bad entry must not blank every other conversation.
   */
  function readOne (id, strict) {
    let raw
    try {
      raw = fs.readFileSync(fileFor(id), 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return null      // genuinely not there
      if (strict) throw err
      return null
    }
    try {
      const c = JSON.parse(raw)
      if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('not an object')
      if (!Array.isArray(c.messages)) throw new Error('no messages array')
      return c
    } catch (err) {
      if (strict) {
        throw new Error('conversation ' + id + ' is unreadable (' + ((err && err.message) || 'invalid') +
          ') — refusing to report it as missing')
      }
      return null
    }
  }

  /** The full transcript, or null when it genuinely does not exist. Throws if unreadable. */
  function get (id) {
    if (!isValidId(id)) return null
    return readOne(id, true)
  }

  /**
   * METADATA ONLY, newest-first by updatedAt. The sidebar needs titles and times; handing
   * it every transcript in the account would put the whole history on the wire to draw a
   * list of names.
   */
  function list ({strict = false} = {}) {
    let names
    try { names = fs.readdirSync(dir) } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error
      return []
    }
    const out = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      if (!isValidId(id)) continue // a stray file is not a conversation
      const c = readOne(id, strict)   // the sidebar remains lenient
      if (!c) continue
      out.push({
        id: c.id,
        title: c.title || t('store.newConversation'),
        createdAt: c.createdAt || null,
        updatedAt: c.updatedAt || c.createdAt || null,
        messageCount: c.messages.length
      })
    }
    out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    return out
  }

  function writeConversation (conversation) {
    // ATOMIC REPLACE — temp file, fsync, rename.
    //
    // writeFileSync truncates and THEN writes, so a reader can see a partial document. That
    // is not theoretical here: with a writer appending, a reader saw an existing
    // conversation as absent 13 times in 9,315 reads, which the route answers as 404 and
    // the sidebar draws as a permanently blank pane. rename is atomic on NTFS and POSIX, so
    // a reader now sees the complete old file or the complete new one and never a half.
    //
    // NO LOCK, deliberately: conversations have exactly one writer (the live server),
    // appends are synchronous within that process, and tests inject the inert store. The
    // truth store next door needed a lock because many processes write it; symmetry with it
    // is not a reason to add one here.
    fs.mkdirSync(dir, { recursive: true })
    const target = fileFor(conversation.id)
    const tmp = target + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2, 10)
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, JSON.stringify(conversation, null, 2))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.renameSync(tmp, target)
    } catch (err) {
      try { fs.unlinkSync(tmp) } catch (_) {}
      throw err
    }
  }

  function reservePublicCompletion (id, receipt, requestId) {
    if (!isValidId(id) || !require('../core/operating/runStore').ID.test(requestId || '') || !require('../topics/publicAnswerFollowups').validReceipt(receipt) || receipt.completionAttempted) throw Error('invalid_public_completion')
    const conversation = readOne(id, true), last = conversation?.messages?.at(-1)
    if (last?.role !== 'assistant' || JSON.stringify(last.publicAnswerReceipt) !== JSON.stringify(receipt)) throw Error('public_completion_context_changed')
    last.publicAnswerReceipt = { ...structuredClone(receipt), completionAttempted: true }
    last.publicCompletionPendingRequestId = requestId
    writeConversation(conversation)
    return structuredClone(last.publicAnswerReceipt)
  }

  /**
   * ONE COMPLETED TURN — the question and the answer, appended together.
   *
   * Called once per completed turn from the UI path and nowhere else. A turn is only
   * written after the reply exists, so a failed turn leaves no half-conversation behind.
   */
  function appendTurn ({ id, userText, replyText, servedBy = null, memorySources = null, now = null, images, operatingRunId = null, developmentPlanRunId = null, codeDiagnosisRunId = null, codeRepairRunId = null, projectWorkRunId = null, projectTaskRunId = null, taskPlanRunId = null, planningOffer = null, planningContext = null, investigationRunId = null, capabilityGapRunId = null, evidenceReport = null, evidenceReportAttempt = false, hrRecheckId = null, publicAnswerReceipt = null, publicCompletionRequestId = null, ownerGoal = null, ownerGoalReference = null, workspaceJobId = null } = {}) {
    if (!isValidId(id)) throw new Error('invalid_conversation_id')
    const attachments = images === undefined ? null : require('../chat/imageAttachments').validateImages(images)
    const ts = now || new Date().toISOString()

    // STRICT, and this is the important one. Lenient here would mean: cannot read the
    // existing conversation → treat it as new → overwrite it with a single turn. That is
    // precisely the erasure ac77ae1 removed from the truth store, and it would apply to
    // the Owner's transcripts rather than to metering.
    const existing = readOne(id, true)
    if (isValidId(hrRecheckId) && existing?.messages.some(m => m.role === 'assistant' && m.hrRecheckId === hrRecheckId)) return { id, count: existing.messages.length }
    if (evidenceReport !== null) {
      const prior = existing?.messages.find(m => m.role === 'assistant' && m.evidenceReport?.id === evidenceReport.id)
      if (prior) {
        if (JSON.stringify(prior.evidenceReport) !== JSON.stringify(evidenceReport)) throw Error('evidence_report_conflict')
        return { id, messageCount: existing.messages.length }
      }
    }
    const conversation = existing || {
      id,
      title: titleFrom(userText),
      createdAt: ts,
      updatedAt: ts,
      messages: []
    }

    // The title is set once, from the first question. A later turn does not rename a
    // conversation the Owner has already learned to recognise in the list.
    if (!conversation.title) conversation.title = titleFrom(userText)

    const goalContract=require('../intake/goal/ownerGoal'),knownGoals=goalContract.goalsFor(conversation)
    const previousOwnerGoal=goalContract.currentGoal(conversation)
    conversation.messages.push({ role: 'user', content: String(userText == null ? '' : userText), servedBy: null, ts, ...(attachments ? { images: attachments } : {}) })
    const assistantMessage = { role: 'assistant', content: String(replyText == null ? '' : replyText), servedBy: servedBy || null, ts }
    if (workspaceJobId !== null) {
      if (!isValidId(workspaceJobId)) throw Error('invalid_workspace_job_id')
      assistantMessage.workspaceJobId = workspaceJobId
    }
    if (memorySources !== null) {
      if (!require('../memory/replySources').validReceipt(memorySources)) throw Error('invalid_memory_sources')
      assistantMessage.memorySources = structuredClone(memorySources)
    }
    if(ownerGoal!==undefined&&ownerGoal!==null){
      const previous=knownGoals.find(g=>g.goalId===ownerGoalReference)||previousOwnerGoal
      const continuation=require('../actions/chat').parseContinuation(String(userText))
      const hostReference=ownerGoalReference===previous?.goalId&&typeof previous?.goalId==='string'
      const statusReference=(hostReference||continuation&&['status','approve','restore','ambiguous'].includes(continuation.kind))&&previous?.goalId===ownerGoal.goalId&&previous?.originalObjective===ownerGoal.originalObjective&&previous?.scopeHash===ownerGoal.scopeHash
      if(!require('../intake/goal/ownerGoal').validGoal(ownerGoal)||(ownerGoal.originalObjective!==String(userText)&&!statusReference))throw Error('invalid_owner_goal')
      assistantMessage.ownerGoal=structuredClone(ownerGoal)
      const records=new Map(knownGoals.map(g=>[g.goalId,g]));records.set(ownerGoal.goalId,structuredClone(ownerGoal))
      conversation.ownerGoals=[...records.values()]
      conversation.activeOwnerGoalId=ownerGoal.goalId
    }
    if (publicAnswerReceipt !== null) {
      if (!require('../topics/publicAnswerFollowups').validReceipt(publicAnswerReceipt)) throw Error('invalid_public_answer_receipt')
      assistantMessage.publicAnswerReceipt = structuredClone(publicAnswerReceipt)
    }
    if (isValidId(publicCompletionRequestId)) assistantMessage.publicCompletionRequestId = publicCompletionRequestId
    if (isValidId(hrRecheckId)) assistantMessage.hrRecheckId = hrRecheckId
    if (evidenceReportAttempt === true) assistantMessage.evidenceReportAttempt = true
    if (evidenceReport !== null) {
      if (!require('../topics/evidenceFollowups').validSnapshot(evidenceReport)) throw Error('invalid_evidence_report')
      assistantMessage.evidenceReport = structuredClone(evidenceReport)
    }
    if (require('../core/operating/runStore').ID.test(investigationRunId || '')) assistantMessage.investigationRunId = investigationRunId
    if (require('../core/operating/runStore').ID.test(capabilityGapRunId || '')) assistantMessage.capabilityGapRunId = capabilityGapRunId
    if (require('../core/taskPlanner/continuation').validOffer(planningOffer, planningOffer?.revision)) assistantMessage.planningOffer = structuredClone(planningOffer)
    if (require('../core/taskPlanner/dialogueContext').validContext(planningContext, planningContext?.revision, id)) assistantMessage.planningContext = structuredClone(planningContext)
    if (typeof operatingRunId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(operatingRunId)) assistantMessage.operatingRunId = operatingRunId
    if (typeof developmentPlanRunId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(developmentPlanRunId)) assistantMessage.developmentPlanRunId = developmentPlanRunId
    if (typeof codeRepairRunId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(codeRepairRunId)) assistantMessage.codeRepairRunId = codeRepairRunId
    if (typeof codeDiagnosisRunId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(codeDiagnosisRunId)) assistantMessage.codeDiagnosisRunId = codeDiagnosisRunId
    if (typeof taskPlanRunId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(taskPlanRunId)) assistantMessage.taskPlanRunId = taskPlanRunId
    if (typeof projectWorkRunId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(projectWorkRunId)) assistantMessage.projectWorkRunId = projectWorkRunId
    if (typeof projectTaskRunId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(projectTaskRunId)) assistantMessage.projectTaskRunId = projectTaskRunId
    conversation.messages.push(assistantMessage)
    conversation.updatedAt = ts

    writeConversation(conversation)
    return { id, messageCount: conversation.messages.length }
  }

  // Host-only evidence refresh. Never creates a goal, changes its scope/binding,
  // selects a different active goal, or fabricates an Owner conversation turn.
  function updateOwnerGoal(id,updated){
    if(!isValidId(id))throw Error('invalid_conversation_id')
    const goals=require('../intake/goal/ownerGoal'),conversation=readOne(id,true),all=goals.goalsFor(conversation),previous=all.find(g=>g.goalId===updated?.goalId)
    if(!previous||!goals.validGoal(updated))throw Error('invalid_owner_goal')
    const immutable=g=>({goalId:g.goalId,requestId:g.requestId,originalObjective:g.originalObjective,scopeHash:g.scopeHash,scopeVersion:g.scopeVersion,constraints:g.constraints,outcomes:g.outcomes.map(o=>({id:o.id,ownerQuote:o.ownerQuote,mandatory:o.mandatory,steps:o.steps,requiredCapabilities:o.requiredCapabilities,authorizationRequirements:o.authorizationRequirements,executionBinding:o.executionBinding}))})
    if(JSON.stringify(immutable(previous))!==JSON.stringify(immutable(updated)))throw Error('owner_goal_scope_changed')
    conversation.ownerGoals=all.map(g=>g.goalId===updated.goalId?structuredClone(updated):g)
    conversation.updatedAt=new Date().toISOString();writeConversation(conversation)
    return {stored:true,goalId:updated.goalId,goalStatus:updated.status}
  }

  /** @returns {boolean} whether a conversation was actually removed. */
  function remove (id) {
    if (!isValidId(id)) return false
    try {
      fs.unlinkSync(fileFor(id))
      return true
    } catch (_) {
      return false // already gone is not an error
    }
  }

  return { list, get, appendTurn, updateOwnerGoal, remove, dir, reservePublicCompletion }
}

/**
 * The process-wide REAL instance. app.js injects it into the demo router explicitly; it is
 * deliberately NOT a default anywhere, because a default writer is how a test suite wrote
 * four fixture conversations into the Owner's data directory.
 */
const conversationStore = createConversationStore()

/**
 * THE INERT STORE — what a caller gets when it did not ask for persistence.
 *
 * READS answer truthfully for a store that holds nothing: an empty list, nothing found,
 * nothing removed. It is not broken, it is empty, and the routes surface that honestly
 * (a 404 rather than an error page).
 *
 * THE WRITE THROWS, and that is the correction this file needed. It used to return
 * `{ id: null, messageCount: 0 }` — a SUCCESS SHAPE. Had the production wiring in app.js
 * ever regressed to the default, conversations would have stopped being saved and nothing
 * anywhere would have said so: the exact silent degradation this inversion was introduced
 * to prevent, reintroduced by the fix for it.
 *
 * `INERT_SAVE` in settingsRouter got this right in the same commit. Two inert
 * implementations in one codebase must not disagree about whether silence is acceptable,
 * and inertStoresAreLoud.test.js now enforces that across every INERT_* export rather than
 * trusting either of them to stay correct on its own.
 */
const INERT_CONVERSATION_STORE = Object.freeze({
  list: () => [],
  get: () => null,
  appendTurn: () => { throw new Error('conversation_store_not_wired') },
  updateOwnerGoal: () => { throw new Error('conversation_store_not_wired') },
  remove: () => false,
  dir: null,
  inert: true
})

module.exports = {
  createConversationStore,
  conversationStore,
  INERT_CONVERSATION_STORE,
  isValidId,
  titleFrom,
  CONVERSATION_DIR_NAME,
  TITLE_MAX
}

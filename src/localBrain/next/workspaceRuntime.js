'use strict'

const { randomUUID } = require('node:crypto')

const ID = /^[a-f0-9-]{36}$/
const MODELS = Object.freeze({
  '9b': { model: 'qwen3.5:9b', engine: 'ollama', thinking: 'off' },
  flash: { model: 'qwen3.8-flash-next-iq3_s', engine: 'strata', thinking: 'native' },
})

function createWorkspaceRuntime({ db, inference, work, buildMessages }) {
  db.exec('CREATE TABLE IF NOT EXISTS workspace_chats(id TEXT PRIMARY KEY, scope TEXT, label TEXT, timeline TEXT)')
  const list = db.prepare('SELECT id,label FROM workspace_chats WHERE scope=? ORDER BY rowid DESC LIMIT 256')
  const lookup = db.prepare('SELECT id,label,timeline FROM workspace_chats WHERE id=? AND scope=?')
  const insert = db.prepare('INSERT INTO workspace_chats VALUES(?,?,?,?)')
  const save = db.prepare('UPDATE workspace_chats SET label=?,timeline=? WHERE id=? AND scope=?')
  const occupied = new Set()

  function get(scope, id) {
    const row = ID.test(id || '') && lookup.get(id, scope)
    if (!row) throw Error('chat_missing')
    return { ...row, timeline: JSON.parse(row.timeline) }
  }

  async function infer(body, history, memory, signal, onProgress, preview = false) {
    const model = MODELS[body.mode]
    if (!model || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 1800 || !Array.isArray(memory)) {
      throw Error('workspace_command_invalid')
    }
    const hits = memory.slice(0, 4)
    const request = buildMessages(history, body.text, { hits })
    const receipt = await inference.ask(body.mode, request, onProgress, { files: [], signal, preview })
    signal?.throwIfAborted()
    if (!receipt?.engine || model.model !== receipt.engine.model || model.engine !== receipt.engine.engine ||
        (body.mode === '9b' ? receipt.engine.thinking !== 'off' : !['on', 'native'].includes(receipt.engine.thinking)) ||
        typeof receipt.result?.answer !== 'string' || !receipt.result.answer.trim()) throw Error('workspace_engine_identity_unconfirmed')
    return { query: body.text, answer: receipt.result.answer, engine: receipt.engine, timing: receipt.timing,
      retrieval: { hits }, inferenceMs: receipt.result.totalMs, firstAnswerMs: receipt.result.firstAnswerMs }
  }

  async function chat(scope, body, memory, signal) {
    const row = get(scope, body.conversationId)
    if (occupied.has(row.id)) throw Error('workspace_conversation_busy')
    if (row.timeline.length >= 16) throw Error('workspace_conversation_limit')
    occupied.add(row.id)
    try {
      const history = row.timeline.flatMap(turn => [{ role: 'user', content: turn.query }, { role: 'assistant', content: turn.answer }])
      const turn = await infer(body, history, memory, signal, () => {})
      save.run(row.timeline.length ? row.label : body.text.slice(0, 28), JSON.stringify([...row.timeline, turn]), row.id, scope)
      return turn
    } finally { occupied.delete(row.id) }
  }

  return async function runtime({ action, scope, body, memory }, signal, onProgress = () => {}) {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw Error('workspace_owner_scope_invalid')
    signal?.throwIfAborted()
    if (action === 'chats/list') return { chats: list.all(scope) }
    if (action === 'chats/get') return get(scope, body.id)
    if (action === 'chats/create') {
      if (list.all(scope).length >= 256) throw Error('workspace_chat_count_limit')
      const id = randomUUID()
      insert.run(id, scope, '新對話', '[]')
      return { id }
    }
    if (action === 'chat') return chat(scope, body, memory, signal)
    if (action === 'chat/embedded') {
      if (Object.keys(body).sort().join() !== 'history,mode,text' || !Array.isArray(body.history) || body.history.length > 16 ||
          body.history.some(row => !row || Object.keys(row).sort().join() !== 'content,role' ||
            !['user', 'assistant'].includes(row.role) || typeof row.content !== 'string' || row.content.length > 1200)) {
        throw Error('workspace_command_invalid')
      }
      return infer(body, body.history, memory, signal, onProgress, true)
    }
    if (action === 'unload') { await inference.close(); return { unloaded: true } }
    if (action === 'work/file') {
      const result = work.artifact(body.id, body.name, scope)
      return { name: result.name, data: result.data.toString('base64') }
    }
    if (action === 'work/job') return work.route(scope, 'GET', 'job/' + body.id)
    if (action === 'work/lessons') return work.route(scope, 'GET', 'lessons')
    if (action === 'work/request') return work.route(scope, 'POST', 'request', body, memory)
    if (['work/stop', 'work/review', 'work/confirm', 'work/cancel'].includes(action)) {
      return work.route(scope, 'POST', action.slice(5), body)
    }
    throw Error('workspace_command_invalid')
  }
}

module.exports = { createWorkspaceRuntime, MODELS }

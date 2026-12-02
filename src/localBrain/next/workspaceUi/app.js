'use strict'
const el = id => document.getElementById(id)
const base = '/api/v1/demo/workspace'
let chat, sending = false
async function api(route, body) {
  const response = await fetch(base + route, { cache: 'no-store', redirect: 'error',
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  const result = await response.json()
  if (!response.ok) throw Error(result.error)
  return result
}
function status(text) { el('status').textContent = text }
function report(error) { status('未完成 · ' + error.message) }
function node(tag, text, className) {
  const item = document.createElement(tag)
  item.textContent = text
  if (className) item.className = className
  return item
}

function turnElement(turn) {
  const element = node('article', '', 'turn')
  element.append(node('p', turn.query, 'user-message'), node('p', turn.answer, 'answer'),
    node('p', [turn.engine.model, turn.engine.engine, turn.engine.thinking].join(' · '), 'trail'))
  for (const hit of turn.retrieval.hits) {
    element.append(node('p', hit.text, 'memory-hit'), node('small', hit.source.id + ' · v' + hit.version, 'trail'))
  }
  return element
}
async function listChats() {
  const { chats } = await api('/chats')
  el('chats').replaceChildren(...chats.map(row => {
    const button = node('button', row.label)
    button.setAttribute('aria-current', String(row.id === chat))
    button.addEventListener('click', () => openChat(row.id).catch(report))
    return button
  }))
}
async function openChat(id) {
  const row = await api('/chats/' + id)
  chat = row.id
  el('timeline').replaceChildren(...row.timeline.map(turnElement))
  if (!row.timeline.length) el('timeline').append(node('p', '呢個係獨立新對話。相關記憶會附上來源。'))
  await listChats()
}


async function createChat() {
  const { id } = await api('/chats', {})
  await openChat(id)
}
el('new-chat').addEventListener('click', () => createChat().catch(report))
el('unload').addEventListener('click', () => api('/unload', {}).then(() => status('模型已卸載。')).catch(report))
el('message').addEventListener('submit', async event => {
  event.preventDefault()
  if (sending) return
  const text = el('query').value
  sending = true
  el('send').disabled = true
  status('正在查閱記憶及本機推理…')
  try {
    if (!chat) await createChat()
    const target = chat
    await api('/chat', { conversationId: target, text, mode: el('mode').value })
    if (el('query').value === text) el('query').value = ''
    if (chat === target) await openChat(target)
    status('已收到本機回覆。')
  } catch (error) { report(error) }
  finally { sending = false; el('send').disabled = false }
})
api('/status').then(result => {
  if (!result.ready) throw Error('工作區本機程序未就緒')
  return listChats()
}).catch(report)

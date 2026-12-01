'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { directory } = require('./experimentControl')

const VERSION = 'owner-workspace-v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/
const LEASE_MS = 10000
const REQUEST_MS = 320000
const MAX_BYTES = 8 * 1024 * 1024
const PREFIX = 'workspace-'
const ACTIONS = new Set(['chats/list', 'chats/create', 'chats/get', 'chat', 'unload',
  'work/lessons', 'work/job', 'work/file', 'work/request', 'work/stop', 'work/review', 'work/confirm', 'work/cancel'])

function openLink(spool, bootCommit, { clock = Date.now } = {}) {
  if (!SHA.test(bootCommit)) throw Error('workspace_boot_invalid')
  const input = path.join(spool, 'requests'), output = path.join(spool, 'responses')
  for (const folder of [spool, input, output]) directory(folder)
  const keyFile = path.join(spool, 'key.hex')
  function read(file, limit) {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limit ||
        fs.realpathSync(file).toLowerCase() !== path.resolve(file).toLowerCase()) throw Error('workspace_frame_invalid')
    const bytes = fs.readFileSync(file)
    if (bytes.length !== stat.size) throw Error('workspace_frame_changed')
    return bytes
  }
  const key = read(keyFile, 80).toString('utf8').trim()
  if (!DIGEST.test(key)) throw Error('workspace_key_invalid')
  const hmac = payload => createHmac('sha256', Buffer.from(key, 'hex')).update(VERSION + '\n' + payload).digest('hex')
  function write(file, value) {
    const payload = JSON.stringify({ version: VERSION, bootCommit, ...value })
    const wire = JSON.stringify({ payload, mac: hmac(payload) })
    if (Buffer.byteLength(wire) > MAX_BYTES) throw Error('workspace_frame_too_large')
    fs.writeFileSync(file, wire, { flag: 'wx' })
  }
  function readSigned(file) {
    try {
      const { payload, mac } = JSON.parse(read(file, MAX_BYTES))
      if (typeof payload !== 'string' || !DIGEST.test(mac) ||
          !timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(hmac(payload), 'hex'))) return null
      const value = JSON.parse(payload)
      return value.version === VERSION && value.bootCommit === bootCommit ? value : null
    } catch { return null }
  }
  function remove(file) {
    try { fs.unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const fileOf = (dir, id) => path.join(dir, PREFIX + id + '.json')
  const heartbeats = [path.join(output, PREFIX + 'ready.json'), path.join(output, PREFIX + 'ready-alt.json')]
  function lease() {
    const now = clock()
    return heartbeats.map(readSigned).filter(v => v && UUID.test(v.peer) &&
      Number.isSafeInteger(v.at) && v.at <= now && now - v.at < LEASE_MS).sort((a, b) => b.at - a.at)[0]
  }
  function valid(value) {
    return ACTIONS.has(value?.action) && DIGEST.test(value.scope) && value.body &&
      typeof value.body === 'object' && !Array.isArray(value.body)
  }
  async function request(frame, signal) {
    if (!valid(frame)) throw Error('workspace_command_invalid')
    const owner = lease()
    if (!owner) throw Error('workspace_local_companion_unavailable')
    const id = randomUUID(), deadline = clock() + REQUEST_MS
    const sent = fileOf(input, id), reply = fileOf(output, id)
    write(sent, { id, peer: owner.peer, deadline, frame })
    try {
      while (clock() < deadline) {
        signal?.throwIfAborted()
        if (lease()?.peer !== owner.peer) throw Error('workspace_companion_changed')
        const result = readSigned(reply)
        if (result) {
          if (result.id !== id || result.peer !== owner.peer || result.scope !== frame.scope) throw Error('workspace_receipt_mismatch')
          if (result.error) throw Error(result.error)
          return result.body
        }
        await delay(125, undefined, { signal })
      }
      throw Error('workspace_command_unconfirmed')
    } finally { remove(sent); remove(reply) }
  }
  async function serve(handler, abort) {
    const peer = randomUUID(), seen = new Map()
    let slot = 0
    const active = new Set()
    function announce() {
      const file = heartbeats[(slot++) % heartbeats.length]
      remove(file)
      write(file, { peer, at: clock() })
    }
    if (lease()) throw Error('workspace_companion_already_running')
    const lock = path.join(output, PREFIX + 'owner.lock')
    fs.writeFileSync(lock, peer, { flag: 'wx' })
    const pulse = setInterval(() => {
      try { announce() } catch { abort.abort() }
    }, 2000)
    try {
      announce()
      while (!abort.signal.aborted) {
        const now = clock()
        for (const [id, deadline] of seen) if (deadline < now) seen.delete(id)
        for (const name of fs.readdirSync(input)) {
          const id = name.slice(PREFIX.length, -5)
          if (!name.startsWith(PREFIX) || !name.endsWith('.json') || !UUID.test(id) || seen.has(id)) continue
          if (active.size >= 12 || seen.size >= 4096) break
          const source = fileOf(input, id), value = readSigned(source)
          if (!value || value.id !== id || value.peer !== peer || !Number.isSafeInteger(value.deadline) ||
              value.deadline <= now || value.deadline > now + REQUEST_MS || !valid(value.frame)) continue
          seen.set(id, value.deadline)
          const handle = async () => {
            const cancel = new AbortController()
            const check = setInterval(() => {
              if (abort.signal.aborted || clock() >= value.deadline || !fs.existsSync(source)) cancel.abort()
            }, 125)
            const response = { id, peer, scope: value.frame.scope }
            try {
              try { response.body = await handler(value.frame, cancel.signal) }
              catch (error) { response.error = /^[a-z_]{1,70}$/.test(error.message) ? error.message : 'workspace_command_unconfirmed' }
              if (!cancel.signal.aborted && !abort.signal.aborted && clock() < value.deadline && fs.existsSync(source)) {
                write(fileOf(output, id), response)
                if (!fs.existsSync(source)) remove(fileOf(output, id))
              }
            } finally { clearInterval(check) }
          }
          const job = handle().catch(() => abort.abort()).finally(() => active.delete(job))
          active.add(job)
        }
        await delay(125)
      }
    } finally {
      clearInterval(pulse)
      await Promise.allSettled(active)
      for (const file of heartbeats) if (readSigned(file)?.peer === peer) remove(file)
      if (fs.readFileSync(lock, 'utf8') === peer) remove(lock)
    }
  }
  return { ready: () => Boolean(lease()), request, serve }
}

module.exports = { openLink }

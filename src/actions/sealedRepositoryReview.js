'use strict'
// A fixed, deny-by-default registration. Changes to this packet require another review.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const ID = 'db550c08-495f-45be-a70b-77e4bc7d9069'
const MODEL = 'claude-sonnet-5-5'
const order = Object.freeze({
  rootId: ID, pr: 251, candidate: '36bfd6d25ae0c397d7623c3c15881c3cdcdc89ec',
  tree: '820fa3ed648914d69c6195600a7f011f1ac458e4', diff: 'ac9f78511e0182024e9d76657dbf183bce39528bf3b2ea98c026a379a7448298',
  payload: 'a65494ecd42efee3f9741193eb6ede34884d204953c325b718fae5c94875e07a',
  bytes: 39330, model: MODEL, effort: 'medium', turns: 1, calls: 1, retries: 0, timeoutMs: 240000,
  tools: false, fallback: false, extraCredits: false
})
const profile = Object.freeze({id: ID, identity: 'owner-pr251-code-review', model: MODEL, effort: 'medium', helper: 1, website: 0, turns: 1})
const digest = data => crypto.createHash('sha256').update(data).digest('hex')
const argHash = 'b4f17654e25f2b2e4482e29bbb57c8ebe2be6a3640ae2de5ad3184d683279418'
function restrictedArgs(args) {
  const next = args.slice()
  for (const [flag,value] of [['--model',MODEL],['--settings','{"disableAllHooks":true,"autoMemoryEnabled":false}'],['--max-turns','1']]) {
    if (next.filter(x => x === flag).length !== 1) throw Error('review_template_changed')
    next[next.indexOf(flag)+1] = value
  }
  return [...next,'--safe-mode','--disable-slash-commands','--no-chrome']
}
function validateDirectory(cwd,expectedDirectory) {
  if (typeof cwd !== 'string' || cwd !== expectedDirectory || !path.isAbsolute(cwd) ||
      fs.realpathSync.native(cwd) !== cwd || fs.readdirSync(cwd).length)
    throw Error('review_wire_unbound')
}
function validateWire(args, options, expectedDirectory) {
  validateDirectory(options.cwd,expectedDirectory)
  if (digest(JSON.stringify(args)) !== argHash || options.timeoutMs !== order.timeoutMs ||
      typeof options.input !== 'string' || Buffer.byteLength(options.input) !== order.bytes || digest(options.input) !== order.payload)
    throw Error('review_wire_unbound')
}
module.exports = {ID, profile, order, restrictedArgs, validateDirectory, validateWire, digest}

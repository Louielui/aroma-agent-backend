'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { setImmediate: nextTick } = require('node:timers/promises')

test('a transient status read failure retries only the read and displays the verified result', async () => {
  const id = 'd45883fc-0117-4e67-bda2-a86f383efd45'
  const reads = [], timers = []
  function element() {
    return {
      children: [], textContent: '', isConnected: true,
      appendChild(child) { this.children.push(child) },
      append(...children) { this.children.push(...children) },
      prepend(child) { this.children.unshift(child) },
      replaceChildren() { this.children = [] },
      setAttribute() {}, addEventListener() {}
    }
  }
  const composer = element(), output = element()
  const window = {
    location: { hostname: 'fixture.invalid' },
    setTimeout(callback) { timers.push(callback) },
    async fetch(url, options) {
      assert.equal(options.method, undefined)
      assert.equal(url, '/api/v1/demo/workspace/work/job/' + id)
      reads.push(url)
      if (reads.length === 1) return { ok: false }
      return { ok: true, json: async () => ({ id, status: 'READBACK_VERIFIED',
        delivery: { results: [{ ref: 'calc:a', value: '11.79', sourceIds: ['f01:r2:c3', 'f01:r2:c2'] }] } }) }
    }
  }
  const script = fs.readFileSync(path.join(__dirname, 'assets', 'unifiedChat.js'), 'utf8')
  vm.runInNewContext(script, { window, AbortSignal, document: { createElement: element, getElementById: () => composer } })
  window.XiangxiangUnifiedChat.mount(key => key, () => null, () => {}).showWork(output, id)
  timers.shift()()
  await nextTick()
  const [status, , detail] = output.children[0].children
  assert.equal(status.textContent, 'unifiedChat.statusUnavailable')
  timers.shift()()
  await nextTick()
  assert.equal(status.textContent, 'unifiedChat.complete')
  assert.equal(detail.children[0].textContent, 'calc:a = 11.79 · f01:r2:c3 · f01:r2:c2')
  assert.equal(reads.length, 2)
  assert.equal(timers.length, 0)
})

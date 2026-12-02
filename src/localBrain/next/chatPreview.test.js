'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { validPreview, createPreview } = require('../../../scripts/localBrain/workspaceAssetChanges/guest/answerPreview.cjs')

test('preview accepts bounded visible text and refuses split metadata, reasoning tags and control bytes', () => {
  assert.equal(validPreview('先處理第一段\nSecond paragraph.'), true)
  for (const value of ['<thi', 'visible <think>', '<analysis>private', '\0hidden', 'x'.repeat(24001)]) {
    assert.equal(validPreview(value), false)
  }
})

test('frames are cumulative and a split reasoning marker is never released', () => {
  let now = 0
  const seen = [], append = createPreview((_stage, detail) => seen.push(detail.text), () => now)
  append('first')
  now = 100; append(' and')
  now = 700; append(' second')
  now = 1300; append('<thi')
  now = 2000; append('nk>hidden')
  assert.deepEqual(seen, ['first', 'first and second'])
})

'use strict'

const MAX_PREVIEW_BYTES = 24000
const TAGS = /<\s*\/?\s*(?:think(?:ing)?|analysis|reasoning)/i
const TRAILING_TAG_START = /<\s*\/?\s*(?:t|th|thi|thin|a|an|ana|anal|analy|analys|analysi|r|re|rea|reas|reaso|reason|reasoni|reasonin)?$/i

function validPreview(text) {
  return typeof text === 'string' && text.length > 0 && Buffer.byteLength(text) <= MAX_PREVIEW_BYTES &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && !TAGS.test(text) && !TRAILING_TAG_START.test(text)
}

function createPreview(emit, now = Date.now) {
  let prefix = '', last = -Infinity
  return delta => {
    if (Buffer.byteLength(prefix) > MAX_PREVIEW_BYTES) return
    prefix += delta
    const time = now()
    if (time - last < 500 || !validPreview(prefix)) return
    last = time
    emit('answer_preview', { text: prefix })
  }
}

module.exports = { validPreview, createPreview }

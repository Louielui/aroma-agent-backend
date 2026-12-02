'use strict'

const MATH = /^(?:(?:請)?計算\s*[:：]?\s*|(?:please\s+)?calculate\s+)?([0-9()+*/.\s-]{3,60})\s*[=？?。]?$/iu
const EXPLICIT_CALCULATION = /核算|重算|(?:請|幫我|請幫我)計算|^(?:please\s+)?calculate\b/iu
const FINANCE = /付款|利潤|毛利|成本|金額|差額|\b(?:cost|profit|margin|invoice|variance)\b/iu
const INVENTORY = /庫存|補貨|產量|\b(?:inventory|stock|replenishment)\b/iu
const QUANTITATIVE = /計算|合計|\b(?:sum|total)\b/iu
const DEEP = /深入分析|深度推理|仔細推理|\b(?:deep analysis|think deeply)\b/iu
const WORK = /^(?:(?:請|幫我|麻煩)\s*)?(?:建立|製作|匯出|生成|起草|派工|執行|用|使用).{0,48}(?:報表|試算表|文件|本機|工作單|Python|Excel|CSV)|^(?:please\s+)?(?:create|build|export|draft|generate|run|use|delegate)\b.{0,80}\b(?:report|workbook|document|local worker|python|xlsx|csv)\b/iu
const ANALYSIS = /(?:比較|權衡|評估|驗證).{0,48}(?:假設|限制|原因|方案|條件)|\b(?:compare|evaluate|reconcile)\b.{0,72}\b(?:trade.?offs?|assumptions?|constraints?|scenarios?|options?)\b/iu

function choose(message, model, files, history) {
  if (files.length || model === 'tools') return 'work'
  const formula = message.match(MATH)?.[1]?.trim()
  if (model === 'auto' && formula && /[+*/-]/.test(formula)) return { formula }
  if (model !== 'auto') return model
  if (WORK.test(message)) return 'work'
  const quantities = message.match(/\p{N}+(?:\.\p{N}+)?/gu)?.length || 0
  if (EXPLICIT_CALCULATION.test(message) ||
      ((quantities || hasPriorQuantities(history)) && (QUANTITATIVE.test(message) || FINANCE.test(message) || INVENTORY.test(message)))) return 'work'
  return DEEP.test(message) || ANALYSIS.test(message) || message.length > 320 || quantities > 2 ||
    history.reduce((total, row) => total + row.content.length, 0) > 3200 ? 'flash' : '9b'
}

function hasPriorQuantities(history) {
  return history.slice(-4).some(row => row.role === 'user' && /\p{N}/u.test(row.content))
}

function workFamily(message, files) {
  const formats = new Set(files.map(file => file.name.toLowerCase().split('.').pop()))
  if (formats.size > 1) return 'multi'
  if (INVENTORY.test(message)) return 'inventory'
  if (FINANCE.test(message)) return 'finance'
  if (formats.has('pdf')) return 'documents'
  return formats.size ? 'spreadsheet' : 'multi'
}

module.exports = { choose, workFamily }

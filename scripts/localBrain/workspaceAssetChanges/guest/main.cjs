
'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const { requireNetworkBoundary, startEngine } = require('./engine.cjs')
const { runWork } = require('./work.cjs')
const { createPreview } = require('./answerPreview.cjs')

const input = 'C:/UnifiedInput', output = 'C:/UnifiedEvidence'
const read = name => JSON.parse(fs.readFileSync(path.join(input, name), 'utf8'))
const send = (name, value) => fs.writeFileSync(path.join(output, name), JSON.stringify(value), { flag: 'wx' })
const progress = name => (stage, detail = {}) =>
  fs.appendFileSync(path.join(output, name + '.jsonl'), JSON.stringify({ stage, detail, utc: new Date().toISOString() }) + '\n')
const model = 'qwen3.5:9b'
const ollamaOrigin = 'http://127.0.0.1:11468'

async function ollama(route, options = {}) {
  return fetch(ollamaOrigin + route, { ...options, redirect: 'error',
    signal: AbortSignal.timeout(options.method ? 120000 : 2000) })
}

async function startOllama(pin) {
  const exe = 'C:/Phase6Ollama/ollama.exe'
  const child = spawn(exe, ['serve'], {
    cwd: 'C:/Phase6Ollama', windowsHide: true, stdio: 'ignore',
    env: { ...process.env, OLLAMA_HOST: ollamaOrigin, OLLAMA_MODELS: 'C:/Phase6OllamaModels',
      OLLAMA_NO_CLOUD: '1', OLLAMA_NOPRUNE: '1', OLLAMA_NUM_PARALLEL: '1', OLLAMA_MAX_LOADED_MODELS: '1' }
  })
  let startupError
  child.on('error', error => { startupError = error.code })
  try {
    for (let i = 0; i < 65; i++) {
      assert.ok(child.exitCode === null && !startupError, 'ollama_exited')
      let installed
      try {
        const response = await ollama('/api/tags')
        if (response.ok) installed = (await response.json()).models.find(item => item.name === model)
      } catch { /* startup in progress */ }
      if (installed) {
        assert.equal(installed.digest, pin, 'ollama_model_digest_mismatch')
        return { ready: { model, engine: 'ollama', thinking: 'off', digest: pin, localOnly: true },
          python:'C:/Phase7Python/python.exe', benchmark:runOllama,
          adapter:()=>({generate:async (messages,options)=>{
            const out=await runOllama(messages,options)
            return {text:out.answer,finishReason:out.finish,usage:{completion_tokens_details:{reasoning_tokens:0}},
              timing:{firstAnswerMs:out.firstAnswerMs,totalMs:out.totalMs},generatedTokens:out.generatedTokens}
          }}) }
      }
      await wait(450)
    }
    throw Error('ollama_readiness_timeout')
  } catch (error) { child.kill(); throw error }
}

async function runOllama(messages, options = {}) {
  const emit = options.onProgress || (() => {})
  let loaded
  try {
    const response = await ollama('/api/ps')
    if (response.ok) loaded = (await response.json()).models.some(item => item.name === model)
  } catch {}
  emit(loaded === true ? 'prompt_processing' : 'model_loading', { resident: loaded ?? null })
  const started = performance.now()
  const response = await ollama('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, think: false, stream: true, keep_alive: '17m',
      ...(options.schema?{format:options.schema}:{}),
      options: { num_ctx: 8192, num_predict: options.schema?Math.min(1800,options.maxTokens||1800):600, temperature: 0.2, top_p: 0.9, top_k: 40, seed: 246 } }) })
  assert.ok(response.ok, 'ollama_http_' + response.status)
  const decoder = new TextDecoder()
  let answer = '', firstAnswerMs = null, buffer = '', result, pieces = 0, last = 0
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let end
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      if (!line.trim()) continue
      const row = JSON.parse(line)
      assert.ok(!row.error && row.model === model, 'ollama_response_identity')
      assert.ok(!row.message?.thinking, 'ollama_thinking_setting_mismatch')
      if (row.message?.content) {
        firstAnswerMs ??= performance.now() - started
        answer += row.message.content
        options.onDelta?.(row.message.content)
        pieces++
        if (pieces === 1 || performance.now() - last >= 500) {
          last = performance.now()
          emit('generating', { pieces, firstAnswerMs })
        }
      }
      if (row.done) result = row
    }
  }
  assert.ok(result?.done && answer.trim(), 'ollama_incomplete')
  let placement
  try {
    const response = await ollama('/api/ps')
    const row = (await response.json()).models.find(item => item.name === model)
    if (row) placement = { bytes: row.size, vramBytes: row.size_vram }
  } catch { /* telemetry unavailable */ }
  return { answer, firstAnswerMs, totalMs: performance.now() - started, finish: result.done_reason,
    loadMs: result.load_duration / 1e6, promptMs: result.prompt_eval_duration / 1e6,
    generatedTokens: result.eval_count, generationMs: result.eval_duration / 1e6, placement }
}

async function main() {
  const session = read('session.json')
  const stage = progress('startup-progress')
  stage('guest_initializing')
  const boundary = await requireNetworkBoundary()
  stage('network_verified', boundary)
  stage(session.model === '9b' ? 'engine_starting' : 'model_loading', { model: session.model })
  const started = performance.now()
  const runner = session.model === '9b' ? await startOllama(session.ollamaSha) : await startEngine(output, 'resident')
  send('ready.json', { id: session.id, boundary, engine: runner.ready, readyMs: performance.now() - started })
  for (;;) {
    for (const id of fs.readdirSync(input).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
      if (!fs.existsSync(path.join(input, id + '.ready')) || fs.existsSync(path.join(output, id))) continue
      const request = read(id)
      assert.equal(request.sessionId, session.id)
      assert.equal(request.id + '.json', id)
      try {
        const onProgress = progress(id.slice(0, -5) + '.progress')
        const result = request.kind ? await runWork(request,runner,input,output,onProgress) :
          await runner.benchmark(request.messages, { mode: 'thinking', budget: 512, onProgress,
            ...(request.preview === true ? { onDelta: createPreview(onProgress) } : {}) })
        send(id, { id: request.id, sessionId: session.id, engine: runner.ready, result })
      } catch (error) {
        send(id, { id: request.id, sessionId: session.id, error: error.message })
      }
    }
    await wait(225)
  }
}
main().catch(error => { send('error.json', { error: error.message }); process.exitCode = 1 })


'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')
const { randomUUID, createHash } = require('node:crypto')
const { StringDecoder } = require('node:string_decoder')
const { validPreview } = require('./guest/answerPreview.cjs')
const { execFileSync, spawn } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')

const stages = new Set(['guest_initializing','network_verified','engine_starting','model_loading','prompt_processing','thinking','generating','engine_ready','tool_running'])
function progressReader(file, emit) {
  const decoder = new StringDecoder('utf8')
  let offset = 0, tail = ''
  return () => {
    let fd
    let named
    try {
      named = fs.lstatSync(file)
      assert.ok(named.isFile() && !named.isSymbolicLink() && named.nlink === 1 &&
        fs.realpathSync(file).toLowerCase() === path.resolve(file).toLowerCase(), 'sandbox_progress_identity')
      fd = fs.openSync(file, 'r')
    }
    catch (error) { if (error.code === 'ENOENT' && !offset) return; throw error }
    try {
      const held = fs.fstatSync(fd), size = held.size
      assert.ok(named.dev === held.dev && named.ino === held.ino && held.nlink === 1, 'sandbox_progress_identity')
      assert.ok(size >= offset && size <= 8 * 1024 * 1024, 'sandbox_progress_limit')
      if (size === offset) return
      const bytes = Buffer.alloc(size - offset)
      const read = fs.readSync(fd, bytes, 0, bytes.length, offset)
      offset += read
      const lines = (tail + decoder.write(bytes.subarray(0, read))).split('\n')
      tail = lines.pop()
      for (const line of lines) {
        const event = JSON.parse(line)
        if (stages.has(event.stage) || (event.stage === 'answer_preview' && validPreview(event.detail?.text))) emit(event.stage, event.detail || {})
      }
    } finally { fs.closeSync(fd) }
  }
}

const wsb = 'C:/Program Files/WindowsApps/MicrosoftWindows.WindowsSandbox_0.8.114.0_x64__cw5n1h2txyewy/wsb.exe'
const baseline = 'C:/Aroma/local-brain-runtime'
const ollamaManifest = baseline + '/models/manifests-v2/ollama.com/library/qwen3.5/9b'
const write = (target, data) => fs.writeFileSync(target, JSON.stringify(data), { flag: 'wx' })
function poll(target) {
  try { return JSON.parse(fs.readFileSync(target, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error }
}
function control(command, args) {
  return JSON.parse(execFileSync(wsb, [command, ...args, '--raw'],
    { timeout: 22000, encoding: 'utf8', windowsHide: true }) || 'null')
}
const list = () => control('list', []).WindowsSandboxEnvironments.map(row => row.Id.toLowerCase())

function configuration(input, output, model) {
  const mappings = [
    [path.join(__dirname, 'guest'), 'C:/UnifiedCode', true], [input, 'C:/UnifiedInput', true],
    [output, 'C:/UnifiedEvidence', false],
    [path.join(__dirname, 'guest-runtime'), 'C:/Phase45Model', true]
  ]
  if (model === '9b') mappings.push([baseline + '/ollama-0.40.16', 'C:/Phase6Ollama', true],
    [baseline + '/models', 'C:/Phase6OllamaModels', true],
    [baseline + '/strata-evaluation-20261127/control/python', 'C:/Phase7Python', true])
  const xml = mappings.map(([host, guest, readOnly]) => '<MappedFolder><HostFolder>' +
    path.win32.normalize(host) + '</HostFolder><SandboxFolder>' + path.win32.normalize(guest) +
    '</SandboxFolder><ReadOnly>' + readOnly + '</ReadOnly></MappedFolder>').join('')
  const template = fs.readFileSync(path.join(__dirname, 'sandbox-template.wsb'), 'utf8')
  let config = template.replace(/<MappedFolder><HostFolder>[^<]+<\/HostFolder><SandboxFolder>C:\\Ablation(?:Input|Evidence)<\/SandboxFolder><ReadOnly>(?:true|false)<\/ReadOnly><\/MappedFolder>/g, '')
  if (model === '9b') config = config.replace('<MemoryInMB>49152</MemoryInMB>', '<MemoryInMB>24576</MemoryInMB>')
  if (model === '9b') config = config.replace(/<MappedFolder><HostFolder>[^<]*strata-evaluation[^<]*<\/HostFolder><SandboxFolder>[^<]+<\/SandboxFolder><ReadOnly>true<\/ReadOnly><\/MappedFolder>/g, '')
  config = config.replace('<MappedFolders>', '<MappedFolders>' + xml)
    .replace(/<LogonCommand>.*<\/LogonCommand>/, '<LogonCommand><Command>C:\\Phase45Model\\node.exe C:\\UnifiedCode\\main.cjs</Command></LogonCommand>')
  assert.ok(config.includes('<Networking>Disable</Networking>') && !config.includes('Ablation'), 'sandbox_configuration_invalid')
  return config
}

function readOllamaPin() {
  const manifestList = fs.readFileSync(ollamaManifest)
  assert.equal(createHash('sha256').update(manifestList).digest('hex'),
    'fdf5fd4cd409881fac86077d7be23e1cb1a4d1c0083108ff81ad557b3dfd7b01', 'ollama_manifest_list_mismatch')
  const entry = JSON.parse(manifestList).manifests.find(row => row.runner === 'llamacpp' && row.format === 'gguf')
  const ollamaSha = entry?.digest.slice(7)
  assert.match(ollamaSha, /^[0-9a-f]{64}$/)
  const selected = fs.readFileSync(baseline + '/models/blobs/sha256-' + ollamaSha)
  assert.equal(createHash('sha256').update(selected).digest('hex'), ollamaSha, 'ollama_manifest_digest_mismatch')
  return { sha: ollamaSha, bytes: manifestList.length + selected.length }
}

function openInference({ idleMs = 240000 } = {}) {
  assert.ok(Number.isSafeInteger(idleMs) && idleMs >= 1000 && idleMs <= 900000,'idle_policy_invalid')
  const marker = path.join(process.env.XIANGXIANG_WORKSPACE_STATE, 'state', 'active-sandbox.json')
  let active, queue = Promise.resolve(), idleTimer
  const run = job => { const result = queue.then(job); queue = result.catch(() => {}); return result }

  function release() {
    clearTimeout(idleTimer)
    const previous = active || poll(marker)
    if (!previous) return
    if (!active && previous.pid !== process.pid) throw Error('another_trial_owns_sandbox')
    assert.match(previous.id, /^[a-f0-9-]{36}$/)
    assert.ok(path.dirname(previous.dir) === path.join(process.env.XIANGXIANG_WORKSPACE_STATE, 'evidence'), 'invalid_sandbox_marker')
    if (list().includes(previous.id)) control('stop', ['--id', previous.id])
    assert.ok(!list().includes(previous.id), 'sandbox_disposal_unverified')
    const receipt = path.join(previous.dir, 'released.json')
    if (!fs.existsSync(receipt)) write(receipt, { id: previous.id, disposed: true, at: new Date().toISOString() })
    fs.unlinkSync(marker)
    active = null
  }

  async function ensure(model, emit, signal) {
    if (active?.model === model && active.ready && list().includes(active.id)) return { switched: false, startupMs: 0 }
    const started = performance.now()
    const switched = Boolean(active && active.model !== model)
    if (switched) emit('switching')
    release()
    assert.deepEqual(list(), [], 'another_sandbox_is_active')
    // Preserve the Phase 5 resident-profile host memory margin.
    assert.ok(os.freemem() >= 65 * 1024 ** 3, 'sandbox_host_headroom_unavailable')
    const id = randomUUID(), dir = path.join(process.env.XIANGXIANG_WORKSPACE_STATE, 'evidence', id)
    const input = path.join(dir, 'input'), output = path.join(dir, 'guest')
    fs.mkdirSync(dir); fs.mkdirSync(input); fs.mkdirSync(output)
    const pin = model === '9b' ? readOllamaPin() : { bytes: 0 }
    write(path.join(input, 'session.json'), { id, model, ...(pin.sha ? { ollamaSha: pin.sha } : {}) })
    const config = configuration(input, output, model)
    fs.writeFileSync(path.join(dir, 'session.wsb'), config, { flag: 'wx' })
    write(marker, { id, dir, pid: process.pid })
    active = { id, dir, input, output, model }
    try {
      emit('sandbox_starting', { model })
      assert.equal(control('start', ['--id', id, '--config', config]).Id.toLowerCase(), id)
      const connector = spawn(wsb, ['connect', '--id', id, '--raw'], { windowsHide: true, stdio: 'ignore' })
      connector.on('error', () => {})
      connector.unref()
      const until = Date.now() + 170000
      const readProgress = progressReader(path.join(output, 'startup-progress.jsonl'), emit)
      while (Date.now() < until) {
        signal?.throwIfAborted()
        readProgress()
        assert.ok(os.freemem() >= 12 * 1024 ** 3, 'sandbox_host_ram_floor')
        const error = poll(path.join(output, 'error.json'))
        if (error) throw Error(error.error)
        const ready = poll(path.join(output, 'ready.json'))
        if (ready) {
          const expected = model === '9b' ? ['qwen3.5:9b', 'ollama'] : ['qwen3.8-flash-next-iq3_s', 'strata']
          assert.deepEqual([ready.id, ready.boundary.externalInterfaces, ready.engine.localOnly,
            ready.engine.model, ready.engine.engine], [id, 0, true, ...expected])
          assert.ok(['ENETUNREACH', 'EHOSTUNREACH'].includes(ready.boundary.blocked))
          active.ready = ready
          emit('engine_ready', { model, engineReadyMs: ready.readyMs })
          return { switched, startupMs: performance.now() - started, engineReadyMs: ready.readyMs, pinReadBytes: pin.bytes }
        }
        await wait(300)
      }
      throw Error('sandbox_readiness_timeout')
    } catch (error) { release(); throw error }
  }

  const api = {
    status: () => ({ model: active?.model ?? null, ready: Boolean(active?.ready) }),
    ask(model, messages, emit = () => {}, work = null) {
      assert.ok(['9b', 'flash'].includes(model), 'invalid_model')
      const queued = performance.now()
      emit('queued', { model })
      return run(async () => {
        clearTimeout(idleTimer)
        const queueMs = performance.now() - queued
        work?.signal?.throwIfAborted()
        const startup = await ensure(model, emit, work?.signal)
        const { id: sessionId, input, output, ready } = active
        const id = randomUUID(), target = path.join(input, id + '.json')
        const request = { id, sessionId, messages, ...(work?.preview ? { preview: true } : {}), ...(work?.request || {}) }
        const started = performance.now()
        try {
          if (work) {
            const dir = path.join(input,id,'sources')
            fs.mkdirSync(dir,{recursive:true})
            for (const file of work.files) {
              assert.match(file.name,/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,75}$/)
              fs.writeFileSync(path.join(dir,file.name),file.data,{flag:'wx'})
            }
          }
          write(target, request)
          fs.writeFileSync(target + '.ready', '', { flag: 'wx' })
          emit('request_dispatched', { model, cachedGuest: startup.startupMs === 0 })
          const end = Date.now() + 230000
          const readProgress = progressReader(path.join(output, id + '.progress.jsonl'), emit)
          while (Date.now() < end) {
            work?.signal?.throwIfAborted()
            readProgress()
            const receipt = poll(path.join(output, id + '.json'))
            if (receipt) {
              assert.equal(receipt.id, id)
              assert.equal(receipt.sessionId, sessionId)
              if (receipt.error) throw Error(receipt.error)
              assert.deepEqual(receipt.engine, ready.engine)
              return { ...receipt, ...(work ? { path: path.join(output,id) } : {}), timing: { queueMs, ...startup, requestMs: performance.now() - started,
                fullMs: performance.now() - queued } }
            }
            await wait(250)
          }
          throw Error('sandbox_inference_timeout')
        } catch (error) {
          error.trialReference={id,session:sessionId}
          release()
          throw error
        }
        finally {
          if (active) idleTimer = setTimeout(() => run(release).catch(error =>
            process.stderr.write(error.message + '\n')), idleMs)
        }
      })
    },
    work(request,files,emit,signal,model='flash') {
      assert.ok(['work','publish','local_worker'].includes(request.kind),'work_kind_invalid')
      assert.ok(['9b','flash'].includes(model),'work_model_invalid')
      return api.ask(model,request.messages || [],emit,{request,files,signal})
    },
    close: () => run(release)
  }
  return api
}
module.exports = { openInference }

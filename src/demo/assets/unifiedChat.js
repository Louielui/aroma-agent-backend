;(function (root) {
  'use strict'

  var base = '/api/v1/demo/unified-chat'
  var workBase = '/api/v1/demo/workspace/work/'
  var jobId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  function node (name, text) {
    var el = document.createElement(name)
    if (text !== undefined) el.textContent = text
    return el
  }
  function get (route) {
    return root.fetch(route, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000) })
  }
  function post (route, payload, stream) {
    return root.fetch(route, {
      method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify(payload)
    })
  }
  function encodeFile (file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader()
      reader.onload = function () { resolve({ name: file.name, base64: String(reader.result).split(',')[1] }) }
      reader.onerror = reject
      reader.readAsDataURL(file)
    })
  }
  function mount (t, activeConversation, changed) {
    var chosen = new WeakMap(), attached = new WeakMap(), generating = new WeakMap()
    var controls = node('div'), select = node('select'), filePicker = node('input')
    var attach = node('button', t('unifiedChat.attach')), clear = node('button', t('unifiedChat.clear')), notice = node('span')
    controls.id = 'unified-chat-controls'
    controls.hidden = true
    select.setAttribute('aria-label', t('unifiedChat.mode'))
    var labels = { original: t('unifiedChat.original'), auto: t('unifiedChat.auto'), '9b': t('unifiedChat.nine'),
      flash: t('unifiedChat.flash'), tools: t('unifiedChat.tools') }
    Object.keys(labels).forEach(function (mode) {
      var option = node('option', labels[mode]); option.value = mode; select.appendChild(option)
    })
    filePicker.type = 'file'; filePicker.accept = '.pdf,.xlsx,.csv'; filePicker.multiple = true; filePicker.hidden = true
    attach.type = clear.type = 'button'
    notice.setAttribute('role', 'status')
    controls.append(select, attach, clear, filePicker, notice)
    document.getElementById('composer-box').prepend(controls)
    function files (conv) { return attached.get(conv) || [] }
    function mode (conv) { return chosen.get(conv) || 'original' }
    function sync () {
      var conv = activeConversation()
      select.value = mode(conv)
      var local = select.value !== 'original'
      controls.parentElement.classList.toggle('unified-local', local)
      var permitted = local && select.value !== '9b'
      attach.hidden = !permitted
      clear.hidden = !files(conv).length
      notice.textContent = files(conv).map(function (file) { return file.name }).join(' · ')
      changed()
    }
    select.addEventListener('change', function () {
      var conv = activeConversation()
      if (!conv) return
      chosen.set(conv, select.value)
      sync()
    })
    attach.addEventListener('click', function () { filePicker.click() })
    clear.addEventListener('click', function () { attached.delete(activeConversation()); sync() })
    filePicker.addEventListener('change', function () {
      var conv = activeConversation(), list = Array.from(filePicker.files)
      filePicker.value = ''
      if (!conv || !list.length) return
      if (list.length > 4 || list.some(function (f) { return !/^[a-z0-9][a-z0-9._-]{0,69}\.(pdf|xlsx|csv)$/i.test(f.name) || f.size < 1 || f.size > 512000 })) {
        notice.textContent = t('unifiedChat.invalidFiles'); return
      }
      attached.set(conv, list)
      sync()
    })
    if (root.location.hostname === '127.0.0.1' && root.location.protocol === 'http:') {
      get(base + '/status').then(function (r) { return r.ok ? r.json() : null }).then(function (status) {
        if (status && status.enabled === true) { controls.hidden = false; sync() }
      }).catch(function () {})
    }
    function progress (stage) {
      if (stage === 'memory_start' || stage === 'retrieving') return t('unifiedChat.memory')
      if (stage === 'queued') return t('unifiedChat.queued')
      if (stage === 'switching') return t('unifiedChat.switching')
      if (['sandbox_starting', 'guest_initializing', 'engine_starting', 'model_loading'].includes(stage)) return t('unifiedChat.loading')
      if (stage === 'thinking') return t('unifiedChat.thinking')
      if (stage === 'generating' || stage === 'answer_preview') return t('unifiedChat.generating')
      if (stage === 'work_progress' || stage === 'tool_running') return t('unifiedChat.working')
      return null
    }
    return {
      sync: sync,
      mode: function (conv) { return controls.hidden ? 'original' : mode(conv) },
      hasFiles: function (conv) { return files(conv).length > 0 },
      clear: function (conv) { attached.delete(conv); sync() },
      request: async function (conv, message, parent) {
        var preview = node('div'), stop = node('button', t('unifiedChat.stopGenerating')), witness = node('span')
        preview.className = 'unified-answer-preview'
        stop.type = 'button'
        preview.hidden = stop.hidden = true
        witness.setAttribute('role', 'status')
        var turn = { attempt: null, preview: preview, stop: stop }
        generating.set(conv, turn)
        parent.append(preview, stop, witness)
        stop.addEventListener('click', async function () {
          if (!turn.attempt || stop.disabled) return
          stop.disabled = true
          try {
            var response = await post(base + '/stop', { conversationId: conv.cid, attempt: turn.attempt })
            if (response.status !== 202) throw Error('chat_stop_unconfirmed')
            witness.textContent = t('unifiedChat.stopping')
          } catch (_) {
            witness.textContent = t('unifiedChat.stopUnconfirmed')
            stop.disabled = false
          }
        })
        return post(base, { conversationId: conv.cid, model: mode(conv), message: message, files: await Promise.all(files(conv).map(encodeFile)) }, true)
      },
      observe: function (conv) {
        var turn = generating.get(conv)
        return function (stage, frame) {
          if (turn && stage === 'accepted' && jobId.test(frame.attempt || '')) {
            turn.attempt = frame.attempt
            turn.stop.hidden = false
          }
          if (turn && stage === 'answer_preview' && typeof frame.text === 'string' &&
              frame.text.length <= 24000 && frame.text.startsWith(turn.preview.textContent)) {
            turn.preview.textContent = frame.text
            turn.preview.hidden = false
          }
          return progress(stage)
        }
      },
      showWork: function (parent, id) {
        if (!jobId.test(id || '')) return
        var receipt = node('section'), status = node('p', t('unifiedChat.working')), detail = node('div')
        var stop = node('button', t('unifiedChat.stop')), started = Date.now(), failures = 0
        status.setAttribute('role', 'status'); stop.type = 'button'; stop.hidden = true
        receipt.append(status, stop, detail); parent.appendChild(receipt)
        stop.addEventListener('click', function () {
          stop.disabled = true
          post(workBase + 'stop', { id: id }).then(function (r) {
            if (!r.ok) throw Error('work_stop_unconfirmed')
          }).catch(function () { status.textContent = t('unifiedChat.stopUnconfirmed') }).finally(function () { stop.disabled = false })
        })
        function show (job) {
          if (job.id !== id) throw Error('work_identity_unconfirmed')
          failures = 0
          var running = ['PLANNING', 'RUNNING'].includes(job.status), approval = job.status === 'AWAITING_APPROVAL'
          stop.hidden = !running
          status.textContent = running ? (progress(job.stage) || t('unifiedChat.working')) : approval ? t('unifiedChat.approval') :
            job.status === 'PROPOSAL_ONLY' ? t('unifiedChat.proposal') :
            job.status === 'NEEDS_CLARIFICATION' ? t('unifiedChat.clarification') :
            ['VERIFIED', 'READBACK_VERIFIED'].includes(job.status) ? t('unifiedChat.complete') :
            job.status === 'ANSWERED' ? t('unifiedChat.answerOnly') : t('unifiedChat.workFailed')
          detail.replaceChildren()
          if (typeof job.answer === 'string') detail.append(node('p', job.answer))
          for (var item of job.delivery?.results || []) detail.append(node('p', item.ref + ' = ' + item.value + ' · ' + item.sourceIds.join(' · ')))
          if (job.delivery?.sourceCells?.length) {
            var verifiedSources = node('details'), values = node('ul')
            verifiedSources.open = job.delivery.results.length === 0
            for (var cell of job.delivery.sourceCells) values.append(node('li', cell.file + ' · ' + cell.ref + ' · ' + cell.value))
            verifiedSources.append(node('summary', t('unifiedChat.verifiedSources')), values)
            detail.append(verifiedSources)
          }
          if (job.plan || job.delivery || job.lessonIds?.length) {
            var proof = node('details')
            proof.append(node('summary', t('unifiedChat.receipt')),
              node('pre', JSON.stringify({ plan: job.plan, sourceManifest: job.delivery?.sourceManifest, lessons: job.lessonIds, sha256: job.delivery?.sha256 }, null, 2)))
            detail.append(proof)
          }
          if (approval && job.status === 'AWAITING_APPROVAL' && typeof job.nativeCommand === 'string' &&
              job.nativeCommand === 'REVIEW ' + id + ' ' + job.planSha256 && /^[a-f0-9]{64}$/.test(job.planSha256)) {
            detail.append(node('pre', job.nativeCommand))
          }
          for (var file of job.verification?.outputs || []) {
            if (!/^[a-z0-9][a-z0-9._-]{0,69}\.(xlsx|csv|md)$/i.test(file.name)) continue
            var link = node('a', file.name)
            link.href = workBase + 'file/' + id + '/' + encodeURIComponent(file.name)
            detail.append(link)
          }
          if ((running || job.status === 'AWAITING_APPROVAL') && receipt.isConnected && Date.now() - started < 600000) root.setTimeout(poll, 1400)
        }
        function poll () {
          if (!receipt.isConnected || Date.now() - started >= 600000) return
          get(workBase + 'job/' + id).then(function (r) {
            if (!r.ok) throw Error('work_unavailable')
            return r.json()
          }).then(show).catch(function () {
            status.textContent = t('unifiedChat.statusUnavailable')
            if (++failures < 4) root.setTimeout(poll, 1500 * failures)
          })
        }
        root.setTimeout(poll, 0)
      }
    }
  }
  if (root) root.XiangxiangUnifiedChat = { mount: mount }
})(typeof window === 'object' ? window : null)

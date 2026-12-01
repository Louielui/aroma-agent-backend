
'use strict'

const workEl = id=>document.getElementById(id)
const statusWork = value=>{workEl('work-status').textContent=value}
const tags = (tag,text)=>{
  const item=document.createElement(tag)
  item.textContent=text
  return item
}
let working, timer, reviewPermit
const stages = {retrieving:'檢索記憶及已驗證方法',queued:'等候模型',sandbox_starting:'啟動 Sandbox',
  engine_ready:'模型就緒',thinking:'本機推理',tool_running:'執行已註冊工具',generating:'生成答案',
  planning:'準備工作',verified:'已獨立驗收',finished:'完成分析'}
const states = {PLANNING:'規劃中',RUNNING:'執行中',AWAITING_APPROVAL:'待原生批准',
  NEEDS_CLARIFICATION:'待澄清或未核實',ANSWERED:'已交分析',READBACK_VERIFIED:'來源及結果已核對',VERIFIED:'已驗收',PROPOSAL_ONLY:'只提供提案',FAILED:'失敗',CANCELLED:'已取消',
  RESULT_UNCERTAIN:'執行結果未能確認'}
async function requestWork(action,body) {
  const response=await fetch('/api/v1/demo/workspace/work/'+action,body===undefined?undefined:{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  })
  const result=await response.json()
  if(!response.ok)throw Error(result.error)
  return result
}
function fileData(file) {
  if(file.size>512000)throw Error('單份檔案上限 512 KB')
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onerror=reject
    reader.onload=()=>resolve({name:file.name,base64:reader.result.split(',')[1]})
    reader.readAsDataURL(file)
  })
}
function display(row) {
  const detail=workEl('work-result')
  detail.replaceChildren(tags("p","工作編號 · "+row.id))
  if(row.answer)detail.append(tags('p',row.answer))
  const delivery=row.delivery
  if(delivery){
    const proof=tags('section','')
    proof.append(tags('strong','工作回執 · '+(states[delivery.status]||delivery.status)))
    if(delivery.execution)proof.append(tags('p','執行證據 '+delivery.execution.receiptSha256))
    for(const result of delivery.results){
      const context=result.operation==='clock_shift'?'（日期位移 '+result.dayOffset+' 日）':''
      proof.append(tags('p',result.ref+' = '+result.value+context+
        (result.sourceIds.length?' · 來源 '+result.sourceIds.join('、'):'')))
    }
    for(const row of delivery.findings)proof.append(tags('p',JSON.stringify(row)))
    if(delivery.sourceCells.length){
      const evidence=tags('details','')
      evidence.append(tags('summary','原始來源'),tags('pre',delivery.sourceCells.map(cell=>cell.ref+' · '+cell.file+' · '+cell.value).join('\n')))
      proof.append(evidence)
    }
    proof.append(tags('small','SHA-256 '+delivery.sha256))
    detail.append(proof)
  }
  if(row.model)detail.append(tags('small',[row.model.model,row.model.engine].filter(Boolean).join(' · ')))
  if(row.binding?.verdict==='READ_ONLY_BINDING_VERIFIED')
    detail.append(tags('p','已核對來源同計劃指紋，派工須經原生批准。'))
  if(row.verification?.steps?.length){
    const proof=tags('details','')
    proof.append(tags('summary','已驗收子任務'),tags('pre',JSON.stringify(row.verification.steps.map(({step,name,value})=>({step,name,value})),null,2)))
    detail.append(proof)
  }
  if(row.lessonIds?.length)detail.append(tags('p','採用經驗來源 '+row.lessonIds.join('、')))
  if(row.memory?.length)detail.append(tags('p','參考記憶 '+row.memory.map(hit=>hit.source).join('、')))
  if(row.plan) {
    const section=tags('details','')
    section.append(tags('summary','核對封存計劃'),tags('pre',JSON.stringify(row.plan,null,2)))
    detail.append(section)
  }
  if(row.nativeCommand && row.status==='AWAITING_APPROVAL') {
    detail.append(tags('p','喺本機終端開啟此工作嘅原生確認入口。'),tags('pre',row.nativeCommand))
  }
  if(row.handoff)detail.append(tags('p',row.handoff.scope),tags('pre',row.handoff.command))
  for(const entry of row.verification?.outputs||[]){
    const a=tags('a',entry.name)
    a.href='/api/v1/demo/workspace/work/file/'+row.id+'/'+encodeURIComponent(entry.name)
    detail.append(a)
  }
  if(row.learning)detail.append(tags('p','經驗狀態 · '+row.learning.status))
  if(row.failure)detail.append(tags('p','工作回報 · '+row.failure))
}
async function pollWork() {
  const row=await requestWork('job/'+working)
  statusWork((states[row.status]||row.status)+' · '+(stages[row.stage]||row.stage))
  display(row)
  const live=['PLANNING','RUNNING'].includes(row.status)
  workEl('work-stop').hidden=!live
  workEl('work-submit').disabled=live
  if(!live&&row.status!=='AWAITING_APPROVAL'){
    clearInterval(timer)
    if(row.learning)await showLessons()
  }
}
function failedWork(error){statusWork('未完成 · '+error.message)}
workEl('work-form').addEventListener('submit',async event=>{
  event.preventDefault()
  workEl('work-submit').disabled=true
  clearInterval(timer)
  try {
    const all=[...workEl('work-files').files]
    if(all.length>4)throw Error('最多四份檔案')
    const result=await requestWork('request',{family:workEl('work-family').value,query:workEl('work-query').value,
      guidance:workEl('work-guidance').value,retryOf:workEl('work-retry').value.trim(),files:await Promise.all(all.map(fileData))})
    working=result.id
    await pollWork()
    if(workEl('work-submit').disabled)timer=setInterval(()=>pollWork().catch(failedWork),900)
  } catch(error){failedWork(error);workEl('work-submit').disabled=false}
})
workEl('work-stop').addEventListener('click',()=>requestWork('stop',{id:working}).catch(failedWork))

async function previewLesson(row) {
  const action=row.status==='active'?'retire':'approve'
  const value=await requestWork('review',{id:row.id,version:row.version,action})
  reviewPermit=value.permit
  workEl('work-preview').textContent=(action==='approve'?'啟用':'更正舊方法並停用')+
    ' · '+row.method+' · 回執 '+row.source.id
  workEl('work-approval').hidden=false
}
async function showLessons() {
  const {lessons,families}=await requestWork('lessons')
  const list=workEl('work-list')
  list.replaceChildren()
  if(!lessons.length)list.append(tags('p','待完成第一項已驗收工作。'))
  for(const row of lessons) {
    const item=tags('article','')
    item.className='memory-hit'
    item.append(tags('strong',families[row.family]+' · '+(row.status==='active'?'現行方法':'待批准')),
      tags('p',row.method),tags('small','驗收來源 '+row.source.id+' · 可信度 '+row.confidence))
    if(row.guidance)item.append(tags('p','Owner 指導 · '+row.guidance))
    if(row.recovery)item.append(tags('p','已覆核嘅修正 · '+row.recovery.observedFailure))
    const button=tags('button',row.status==='active'?'審閱並停用':'審閱並啟用')
    button.addEventListener('click',()=>previewLesson(row).catch(failedWork))
    item.append(button)
    list.append(item)
  }
}
workEl('work-refresh').addEventListener('click',()=>showLessons().catch(failedWork))
async function respond(action) {
  const nonce=reviewPermit?.nonce
  reviewPermit=undefined
  workEl('work-approval').hidden=true
  if(!nonce)return
  await requestWork(action,{nonce})
  await showLessons()
}
workEl('work-confirm').addEventListener('click',()=>respond('confirm').catch(failedWork))
workEl('work-cancel').addEventListener('click',()=>respond('cancel').catch(failedWork))

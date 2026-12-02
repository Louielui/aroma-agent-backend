'use strict'
const fs=require('node:fs'),path=require('node:path')
const assert=require('node:assert/strict')
const sample=Object.freeze({temperature:0.2,top_p:0.9,top_k:40,min_p:0,repeat_penalty:1,presence_penalty:0,frequency_penalty:0,repeat_last_n:64,seed:246})
function testRequest(root){
  const lines=fs.readFileSync(path.join(root,'incident','134912bb-30fd-442e-a66e-649e607e1a6f','trace.jsonl'),'utf8')
    .trim().split(/\r?\n/).map(JSON.parse)
  return lines.find(row=>row.type==='model_input').data.messages
}
async function query(pin,messages,options){
  const start=performance.now(),ts=new Date().toISOString()
  const native=options.mode!=='instant'
  const body={model:pin.model,messages,stream:true,stream_options:{include_usage:true},...sample,max_tokens:3000,
    chat_template_kwargs:native?{enable_thinking:true,reasoning_effort:'low'}:{enable_thinking:false},
    ...(native?{reasoning_budget_tokens:options.budget??512}:{}),
    ...(options.schema?{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object'}}}}:{})}
  const emit=options.onProgress || (()=>{})
  emit('prompt_processing')
  const response=await fetch(pin.url+'/v1/chat/completions',{method:'POST',redirect:'error',headers:{
    authorization:'Bearer '+pin.key,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(210000)})
  assert.ok(response.ok,'local_http_'+response.status)
  const decoder=new TextDecoder()
  let buffer='',firstWireMs=null,firstReasonMs=null,firstAnswerMs=null,answer='',usage,timings,finish,done=false,frames=0,pieces=0,last=0
  for await(const chunk of response.body){
    buffer+=decoder.decode(chunk,{stream:true})
    let i
    while((i=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,i).trim();buffer=buffer.slice(i+1)
      if(!line.startsWith('data:')) continue
      const data=line.slice(5).trim()
      if(data==='[DONE]'){done=true;continue}
      const row=JSON.parse(data)
      if(row.error)throw Error('provider_'+(row.error.code||row.error.type||'error'))
      if(row.prompt_progress&&!row.model)continue
      assert.equal(row.model,pin.model)
      frames++
      firstWireMs??=performance.now()-start
      const choice=row.choices?.[0]
      const delta=choice?.delta
      if((delta?.reasoning_content||delta?.reasoning)&&firstReasonMs===null){firstReasonMs=performance.now()-start;emit('thinking')}
      if(delta?.content){firstAnswerMs??=performance.now()-start;answer+=delta.content;options.onDelta?.(delta.content);pieces++;if(pieces===1||performance.now()-last>=500){last=performance.now();emit('generating',{pieces,firstAnswerMs})}}
      finish=choice?.finish_reason||finish
      usage=row.usage||usage
      timings=row.timings||timings
    }
  }
  assert.ok(done&&finish==='stop','benchmark_incomplete')
  assert.equal(native,(usage?.completion_tokens_details?.reasoning_tokens??0)>0,'benchmark_mode_unconfirmed')
  return {ts,firstWireMs,firstReasonMs,firstAnswerMs,totalMs:performance.now()-start,frames,usage,timings,finish,answer,options}
}
async function suite(pin,messages,output,arms){
  for(const arm of arms){
    const report=await query(pin,messages,arm)
    fs.writeFileSync(path.join(output,arm.label+'.json'),JSON.stringify(report,null,2),{flag:'wx'})
  }
}
module.exports={query,suite,testRequest}

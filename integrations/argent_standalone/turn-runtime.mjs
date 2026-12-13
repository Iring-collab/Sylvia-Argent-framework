/**
 * P1-64 non-Host turn seam. Local sandbox adapter, no listener or credential grant.
 * The trusted host supplies native messages, verified sources, a model adapter and
 * an AEGIS release decision. Conversation/model text is never authorization.
 * Reuse existing ARGENT domain code; do not persist derived prompt material.
 */
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {projectConversationFocus} from '../../argent/silverline/core/conversation-focus.mjs'
import {classifyRecallDocument,decideContextAdmission} from '../../argent/silverline/core/context-admission.mjs'
import {composeTurnContext as composeContextV163} from '../../argent/silverline/core/context-composer.mjs'
import {compileCore} from '../../argent/morph/core/frozen-baseline.mjs'
import {compilePacket,assertPacketWithinLimits} from '../../argent/morph/core/dynamic/packet.mjs'
import {StallGuardObserver} from '../../argent/pulse/core/stallguard.mjs'

const sha=text=>createHash('sha256').update(text,'utf8').digest('hex')
const hashOk=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const idOk=v=>typeof v==='string'&&/^[A-Za-z0-9._:-]{1,180}$/.test(v)
const documents=['persona','privacy_fence','interim_directives']
const kindOf=v=>({events:'event',episodes:'episode'}[v]??v)

function governance(rows){
  return documents.map(name=>{
    const row=rows?.[name]
    if(row?.document!==name||typeof row.text!=='string'||!row.text.trim()||
       !hashOk(row.sha256)||sha(row.text)!==row.sha256||typeof row.path!=='string'||!row.path)
      throw Error('unverified governance: '+name)
    return Object.freeze({document:name,text:row.text,sha256:row.sha256,path:row.path})
  })
}

export class SandboxTurnRuntime {
  constructor({bridge,services,model,now=Date.now}){
    if(!bridge?.binding||typeof bridge.check!=='function'||
       typeof bridge.capture!=='function'||typeof bridge.history!=='function'||
       typeof model?.generate!=='function')
      throw Error('trusted fixture bridge and model adapter required')
    for(const name of ['readGovernance','room','search','authorizeRecall','resolve','authorizeOutput'])
      if(typeof services?.[name]!=='function')throw Error('missing host service: '+name)
    this.bridge=bridge
    this.services=services
    this.model=model
    this.now=now
    this.pulse=new StallGuardObserver({now})
    this.running=false
  }

  async recall(query){
    const {bridge,services}=this
    bridge.check('recall')
    const result=await services.search(query,bridge.binding)
    const candidates=Array.isArray(result?.results)?result.results:[]
    const refs=[],texts=[]
    let chars=0
    for(const c of candidates.slice(0,20)){
      if(refs.length>=8||typeof c?.reference!=='string'||!c.reference||
         refs.includes(c.reference))continue
      // Only a trusted host decision on candidate metadata may authorize read.
      if(await services.authorizeRecall(c,bridge.binding)!==true)continue
      bridge.check('recall')
      const evidence=await services.resolve(c.reference,bridge.binding)
      if(evidence?.reference!==c.reference||evidence.source_verified!==true||
         !hashOk(evidence.source_sha256)||typeof evidence.source_path!=='string'||
         typeof evidence.content!=='string'||!evidence.content.trim())continue
      const scope=classifyRecallDocument({kind:kindOf(evidence.kind??c.kind),
        ref:evidence.source_path})
      if(!decideContextAdmission({kind:'recall',scope,matched:true,authorized:true,
        currentSessionId:bridge.binding.sessionId}).allow)continue
      const item='['+c.reference+'] '+evidence.content.trim()
      if(chars+item.length+(texts.length?1:0)>3500)continue
      chars+=item.length+(texts.length?1:0)
      refs.push(c.reference);texts.push(item)
    }
    bridge.check('recall')
    return refs.length?{authorized:true,sourceRefs:refs,text:texts.join('\n')}:null
  }

  async run({message,replyId,replySeq}={}){
    if(this.running)throw Error('fixture turn already running')
    this.running=true
    const {bridge,services,model}=this
    const sessionId=bridge.binding.sessionId
    const turnId=message?.messageId
    let started=false
    try{
      bridge.check('generate')
      if(message?.role!=='user'||message.sessionId!==sessionId||!idOk(turnId)||
         !idOk(replyId)||replyId===turnId||!Number.isSafeInteger(replySeq)||
         !Number.isSafeInteger(message.seq)||replySeq<=message.seq)
        throw Error('invalid native turn anchor')
      // The existing ATLAS writer verifies idempotence or rejects divergent raw
      // bytes. Never generate a second answer for a completed durable turn.
      bridge.capture(message)
      const history=bridge.history()
      const prior=history.find(x=>x.seq===replySeq)
      if(prior){
        if(prior.role!=='assistant'||prior.native_message_id!==replyId)
          throw Error('native reply sequence conflict')
        return {state:'already_completed',replyId,modelInvoked:false}
      }
      if(history.some(x=>x.seq>message.seq))
        return {state:'needs_host_resume',reason:'later_native_events_exist',modelInvoked:false}

      const room=await services.room(bridge.binding)
      if(room?.sessionId!==sessionId||room.trusted!==true||room.scene!=='private'||
         room.routeProof!=='mapped')
        throw Error('fixture target not authorized')
      bridge.check('project_context')
      const gov=governance(await services.readGovernance(bridge.binding))
      const focus=projectConversationFocus({sessionId,titleRecord:room.titleRecord,
        taskAnchor:room.taskAnchor,targetAuthorized:true,nowMs:this.now(),
        recentUserTurns:[{sessionId,role:'user',humanVerified:true,authorized:true,
          sourceVerified:true,sourceRef:'session:'+sessionId+'/message/'+turnId,
          occurredAtMs:message.time,text:message.text}]})
      const recall=await this.recall(message.text)
      const plan=composeContextV163({currentSessionId:sessionId,currentTurnId:turnId,
        focus:focus.text?{authorized:true,text:focus.text,sourceRefs:focus.sourceRefs,
          revisionKey:focus.revisionKey,taskId:focus.taskId}:null,recall})
      // The fixture host can supply the independently pinned frozen baseline.
      // Do not revive historical tendency snapshots or invent a model profile.
      let core=null,packet=null
      if(typeof services.baseline==='function'){
        const spec=await services.baseline(bridge.binding)
        if(spec){
          const root=path.dirname(bridge.writer.rawDir)
          const source=fs.realpathSync(spec.path)
          const relative=path.relative(root,source)
          if(relative.startsWith('..')||path.isAbsolute(relative)||source!==spec.path||!hashOk(spec.sha256))
            throw Error('fixture baseline path or digest unverified')
          const compiled=compileCore(source,{expectedSha256:spec.sha256})
          if(!compiled.ok)throw Error('MORPH baseline: '+compiled.reason)
          core={text:compiled.text,sha256:compiled.baselineSha256}
          const route=typeof services.modelRoute==='function'?
            await services.modelRoute(bridge.binding):null
          const p=compilePacket({message:message.text,modelKey:route?.modelKey,
            modelVerified:route?.verified===true})
          if(p.ok){assertPacketWithinLimits(p.text);packet=p.text}
        }
      }
      bridge.check('generate')
      this.pulse.observe({kind:'turn_start',sessionId,turnId,at:this.now()})
      started=true
      const signals=[]
      let lastToolSeq=message.seq
      // Native tool evidence comes from the trusted local model adapter, not
      // a model-authored claim. It is archived before PULSE sees commitment.
      const observe=async event=>{
        bridge.check('observe')
        if(!['tool_call','tool_result','text'].includes(event?.kind))return []
        const normalized={...event,sessionId,turnId}
        if(event.kind==='tool_call'||event.kind==='tool_result'){
          const raw=event.nativeMessage
          if(raw?.role!=='tool'||raw.sessionId!==sessionId||
             !Number.isSafeInteger(raw.seq)||raw.seq<=message.seq||raw.seq>=replySeq||
             raw.seq<lastToolSeq)throw Error('invalid native tool event')
          const stored=bridge.capture(raw)
          if(!['written','duplicate'].includes(stored.state))throw Error('tool capture failed')
          lastToolSeq=Math.max(lastToolSeq,raw.seq)
          normalized.eventId=raw.messageId
          normalized.at=raw.time
          normalized.committed=true
          normalized.progressVerified=typeof services.verifyProgress==='function'&&
            await services.verifyProgress(event,bridge.binding)===true
        }else{
          if(typeof services.verifyStream!=='function'||
             await services.verifyStream(event,bridge.binding)!==true)return []
        }
        const observed=this.pulse.observe(normalized)
        signals.push(...observed)
        return observed
      }
      // A real host controls the actual request and ephemeral delivery. This
      // fixture calls its adapter once; neither a plan nor a diagnostic is ACK.
      const generated=await model.generate({sessionId,turnId,
        governance:gov,context:plan.selected,morph:{core,packet},
        history:history.map(r=>({role:r.role,text:r.text,seq:r.seq})),
        observe})
      if(typeof generated?.text!=='string'||!generated.text.trim())
        throw Error('model adapter returned no candidate')
      bridge.check('release')
      const decision=await services.authorizeOutput({sessionId,turnId,
        governance:gov.map(r=>({document:r.document,sha256:r.sha256})),
        sourceRefs:plan.selected.flatMap(x=>x.sourceRefs),
        historyRefs:history.map(r=>({seq:r.seq,sourceHost:r.source_host,
          nativeMessageId:r.native_message_id,sha256:r.raw_sha256??r.rawSha256})),
        baselineSha256:core?.sha256??null,morphPacket:Boolean(packet),
        candidate:generated.text},bridge.binding)
      if(decision?.allowed!==true)
        return {state:'output_denied',reason:decision?.reason??'authorization_missing',
          modelInvoked:true}
      bridge.check('release')
      const reply=bridge.capture({sessionId,messageId:replyId,seq:replySeq,
        time:this.now(),role:'assistant',text:generated.text})
      return {state:'completed',replyId,sourceSha256:reply.source_sha256,modelInvoked:true,
        governanceSha256:gov.map(r=>r.sha256),contextKinds:plan.selected.map(x=>x.kind),
        morphPacket:Boolean(packet),pulseSignals:signals.map(x=>({signal:x.signal,confidence:x.confidence}))}
    }finally{
      if(started)this.pulse.observe({kind:'turn_end',sessionId,turnId,at:this.now()})
      this.running=false
    }
  }
}

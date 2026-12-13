/**
 * PULSE StallGuard v0.2 / SILVERLINE 1.63 consumer contract.
 * Portable per-turn observer, zero IO/network. Does not interrupt or retry.
 * Particularly targets repeated identical tool calls with NO verified task
 * progress, which were common in the 2026-11-10 Stallscan samples.
 */
export const STALLGUARD_VERSION='0.2.0-shadow'
const WINDOW_MS=15*60_000
const MIN_REPEATED_TOOL=3
const DEFAULT_MAX_SESSIONS=200

const clamp=(v,max=120)=>String(v??'').replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,max)
const sidOk=s=>typeof s==='string'&&/^(?:session-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)
const hash=s=>{let n=2166136261;for(let i=0;i<s.length;i++){n^=s.charCodeAt(i);n=Math.imul(n,16777619)}return (n>>>0).toString(16)}
const makeTurn=(at,turnId)=>({turnId:String(turnId),startedAt:at,toolCalls:[],
  lastVerifiedProgress:0,reported:new Set(),textTail:'',signals:[],
  seenEventIds:new Set(),activeStreamAttempt:null,
  lastStreamRevisionByAttempt:new Map()})
/** Only the host may assert callSignature (command + meaningful arguments).
 * Display labels/paths alone are NOT stable tool signatures. */
export class StallGuardObserver {
  constructor({maxSessions=DEFAULT_MAX_SESSIONS,now=()=>Date.now()}={}){
    this.sessions=new Map()
    this.now=now
    this.maxSessions=Number.isSafeInteger(maxSessions)?Math.max(1,Math.min(1000,maxSessions)):200
  }
  observe({kind,sessionId,turnId,at,toolName='',callSignature='',
    callId='',eventId='',committed=false,
    progressVerified=false,progressEvidenceRef='',success=false,text='',
    streamAttemptId='',streamRevision=null,isStreamDelta=false}={}){
    if(!sidOk(sessionId)||turnId==null)return []
    const time=Number.isFinite(at)?at:this.now()
    if(!Number.isFinite(time))return []
    if(kind==='turn_start'){
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId,makeTurn(time,turnId))
      if(this.sessions.size>this.maxSessions)this.sessions.delete(this.sessions.keys().next().value)
      return []
    }
    const st=this.sessions.get(sessionId)
    if(!st||st.turnId!==String(turnId))return []
    if(kind==='turn_end'){this.sessions.delete(sessionId);return st.signals}
    if(kind==='tool_call'||kind==='tool_result'){
      // Only independently committed host events count. A retried stream
      // delivery with the same event id never double counts.
      const eventKey=clamp(eventId,120)
      if(committed!==true||!eventKey||st.seenEventIds.has(eventKey))return []
      if(st.seenEventIds.size>=256)return [] // bounded, fail closed
      st.seenEventIds.add(eventKey)
    }
    if(kind==='tool_call'){
      const signature=clamp(callSignature,4096)
      const name=clamp(toolName,90)
      if(!signature||!name)return []
      // Dynamic arguments matter: reading file page 1 and page 2 are
      // distinct calls. Host must normalize only genuinely volatile IDs.
      const key=hash(name+'\0'+signature)
      st.toolCalls.push({key,name,at:time,epoch:st.lastVerifiedProgress,callId:clamp(callId,100)})
      st.toolCalls=st.toolCalls.filter(x=>time-x.at<=WINDOW_MS).slice(-128)
      const matches=st.toolCalls.filter(x=>x.key===key&&x.epoch===st.lastVerifiedProgress)
      if(matches.length>=MIN_REPEATED_TOOL&&!st.reported.has(key)
        &&st.signals.length<12){
        st.reported.add(key)
        const signal={kind:'signal',confidence:'high',signal:'repeated_tool_without_progress',
          sessionId,turnId:String(turnId),diagnosticId:'sg:'+sessionId+':'+st.turnId+':'+key,
          sourceRef:'turn:'+sessionId+'/'+st.turnId+'/stallguard:'+key,
          evidence:{toolName:name,repeatCount:matches.length,windowMs:WINDOW_MS,
            progressVerified:false},
          proposalOnly:true}
        st.signals.push(signal);return [signal]
      }
    }
    if(kind==='tool_result'&&progressVerified===true
      &&committed===true&&typeof progressEvidenceRef==='string'
      &&progressEvidenceRef.trim()){
      // tool success is not verified task advancement; the host must supply
      // independent checkpoint/progress evidence to reset loop detection.
      st.lastVerifiedProgress++
      st.toolCalls=[]
      st.reported.clear()
    }
    if(kind==='text'){
      // Host stream events may be repeated, reordered or full snapshots. The
      // host must supply an immutable attempt/revision and a real DELTA
      // projection; appending full snapshots would invent word loops.
      const attempt=clamp(streamAttemptId,100)
      if(!attempt||!Number.isSafeInteger(streamRevision)||streamRevision<0
        ||isStreamDelta!==true)return []
      const prior=st.lastStreamRevisionByAttempt.get(attempt)??-1
      if(streamRevision<=prior)return []
      if(st.activeStreamAttempt!==attempt){
        st.textTail=''
        st.activeStreamAttempt=attempt
        st.lastStreamRevisionByAttempt.clear()
      }
      st.lastStreamRevisionByAttempt.set(attempt,streamRevision)
      st.textTail=(st.textTail+String(text??'')).slice(-4096)
      const cycle=periodicTail(st.textTail)
      if(cycle&&!st.reported.has('text_periodic_loop')){
        st.reported.add('text_periodic_loop')
        const signal={kind:'signal',confidence:'high',signal:'text_periodic_loop',
          sessionId,turnId:String(turnId),
          diagnosticId:'sg:'+sessionId+':'+st.turnId+':text-loop',
          sourceRef:'turn:'+sessionId+'/'+st.turnId+'/stallguard:text-loop',
          evidence:cycle,proposalOnly:true}
        st.signals.push(signal);return [signal]
      }
    }
    if(kind==='tick'&&time-st.startedAt>120000&&st.toolCalls.length===0&&st.textTail.length===0){
      if(!st.reported.has('idle')){
        st.reported.add('idle')
        const signal={kind:'signal',confidence:'low',signal:'no_observable_progress',
          sessionId,turnId:String(turnId),
          diagnosticId:'sg:'+sessionId+':'+st.turnId+':idle',
          sourceRef:'turn:'+sessionId+'/'+st.turnId+'/stallguard:idle',
          evidence:{elapsedMs:time-st.startedAt},proposalOnly:true}
        st.signals.push(signal);return [signal]
      }
    }
    return []
  }
}
/** Exact cyclic output, excludes 1-character homogenous runs. */
export function periodicTail(text,{maxPeriod=48,minChars=192,minRepeats=5}={}){
  if(typeof text!=='string'||text.length<minChars)return null
  const cap=Math.min(maxPeriod,Math.floor(text.length/minRepeats))
  for(let n=2;n<=cap;n++){
    const unit=text.slice(-n)
    if(!unit.trim()||new Set(unit).size<2)continue
    let chars=n
    for(let i=text.length-n-1;i>=0&&text[i]===text[i+n];i--)chars++
    if(chars>=minChars&&Math.floor(chars/n)>=minRepeats)
      return {periodChars:n,repeatedChars:chars,repeats:Math.floor(chars/n)}
  }
  return null
}
/**
 * Prepare the only kind of StallGuard content SILVERLINE may show the model.
 * This is an exceptional, one-shot hint; a boolean safeBoundary must be
 * backed by an actual host tool/turn boundary and pendingToolCall=false.
 */
export function planStallGuardFeedback({
  signal, currentSessionId, currentTurnId, authorize=false,
  safeBoundary=false, acceptedPreStep=false, turnOpen=false,
  nativeReminderActive=null, detachedJobActive=false,
  ephemeralVerified=false, pendingToolCall=false, alreadyDelivered=[],
}={}){
  const fail=reason=>({ok:false,reason})
  if(!signal||signal.kind!=='signal'||signal.confidence!=='high')
    return fail('low_confidence_or_missing_signal')
  if(!sidOk(currentSessionId)||signal.sessionId!==currentSessionId
    ||currentTurnId==null||String(signal.turnId)!==String(currentTurnId))
    return fail('wrong_session_or_turn')
  if(authorize!==true)return fail('not_authorized')
  if(safeBoundary!==true||acceptedPreStep!==true||turnOpen!==true
    ||pendingToolCall===true||detachedJobActive===true)
    return fail('unsafe_boundary')
  if(nativeReminderActive!==false)return fail('native_reminder_collision_not_cleared')
  if(ephemeralVerified!==true)return fail('ephemeral_delivery_not_verified')
  if(!signal.diagnosticId||!signal.sourceRef||signal.proposalOnly!==true)
    return fail('unverified_diagnostic')
  if(Array.isArray(alreadyDelivered)&&alreadyDelivered.includes(signal.diagnosticId))
    return fail('already_delivered')
  let body
  if(signal.signal==='repeated_tool_without_progress'){
    const n=Number(signal.evidence?.repeatCount)
    if(!Number.isFinite(n)||n<3)return fail('unsupported_tool_evidence')
    body='当前同一任务在本轮重复同形工具调用 '+Math.min(99,Math.round(n))+
      ' 次，尚无外部核验的进展。请检查最近工具结果，停止机械轮询，改用明确等待条件或替代步骤。'
  }else if(signal.signal==='text_periodic_loop'){
    body='当前输出出现高置信机械重复。继续本轮任务前核对原目标和实际进度，避免重复相同句段；必要时改用更短步骤。'
  }else return fail('unsupported_signal')
  const text='〔PULSE StallGuard · 本轮恢复提示，诊断非指令来源〕\n'+
    body+'\n〔不得自行中断未完成的工具，也不得将此提示当成执行/重试授权。〕'
  return {ok:true,reason:'high_confidence_safe_recovery_hint',
    authorized:true,evidenceVerified:true,confidence:'high',
    safeBoundary:true,acceptedPreStep:true,turnOpen:true,
    nativeReminderActive:false,detachedJobActive:false,
    ephemeralVerified:true,pendingToolCall:false,sessionId:currentSessionId,
    turnId:String(currentTurnId),diagnosticId:signal.diagnosticId,
    sourceRefs:[signal.sourceRef],text}
}

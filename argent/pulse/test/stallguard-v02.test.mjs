import test from 'node:test'
import assert from 'node:assert/strict'
import {StallGuardObserver,planStallGuardFeedback as hint,
  periodicTail,STALLGUARD_VERSION} from '../core/stallguard.mjs'
const sid='session-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const other='session-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const at=Date.parse('2026-11-24T09:10:00Z')
const observer=()=>new StallGuardObserver({now:()=>at})
let nextCommittedSeq=0
const call=(o,turnId='T1',atMs=at,signature='ssh -p 2222 status',extra={})=>
  o.observe({kind:'tool_call',sessionId:sid,turnId,at:atMs,
    toolName:'bash',callSignature:signature,committed:true,
    eventId:'tool-call-'+(++nextCommittedSeq),...extra})
test('01: version remains shadow until actually wired',()=>assert.equal(STALLGUARD_VERSION,'0.2.0-shadow'))
test('02: identical tool calls three times without verified progress signal once',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 assert.deepEqual(call(o),[]);assert.deepEqual(call(o),[])
 const s=call(o);assert.equal(s.length,1)
 assert.equal(s[0].signal,'repeated_tool_without_progress')
 assert.equal(s[0].confidence,'high')
 assert.equal(call(o).length,0)
})
test('03: successful tool result alone does not prove progress',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);o.observe({kind:'tool_result',sessionId:sid,turnId:'T1',
   success:true,progressVerified:false,committed:true,eventId:'tool-result-no-progress'})
 call(o);assert.equal(call(o).length,1)
})
test('04: independently verified progress resets repetitive tool streak',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);o.observe({kind:'tool_result',sessionId:sid,turnId:'T1',
   success:true,progressVerified:true,progressEvidenceRef:'commit:verified-progress',committed:true,eventId:'tool-result-progress'})
 call(o);call(o);assert.equal(o.observe({kind:'tick',sessionId:sid,turnId:'T1'}).length,0)
})
test('05: reading distinct offsets is not the same operation',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 assert.equal(call(o,'T1',at,'read file offset=0 limit=100').length,0)
 assert.equal(call(o,'T1',at,'read file offset=100 limit=100').length,0)
 assert.equal(call(o,'T1',at,'read file offset=200 limit=100').length,0)
})
test('06: repeated operations outside a 15-minute window are not one loop',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o,'T1',at+16*60_000)
 assert.equal(call(o,'T1',at+32*60_000).length,0)
})
test('07: different sessions never share a loop counter',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 o.observe({kind:'turn_start',sessionId:other,turnId:'T1',at})
 call(o);call(o)
 assert.equal(o.observe({kind:'tool_call',sessionId:other,turnId:'T1',at,
  toolName:'bash',callSignature:'ssh -p 2222 status',committed:true,eventId:'other-tool-1'}).length,0)
})
test('08: stale turn output must be rejected',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 assert.equal(call(o,'old').length,0)
})
test('09: unknown and unsupported tool call shapes fail closed',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 for(let i=0;i<5;i++)assert.deepEqual(call(o,'T1',at,'',{toolName:''}),[])
})
test('10: exact periodic output creates a high-confidence signal',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 const a=o.observe({kind:'text',sessionId:sid,turnId:'T1',at,text:'abcXY'.repeat(45),
   streamAttemptId:'attempt-A',streamRevision:1,isStreamDelta:true})
 assert.equal(a.length,1);assert.equal(a[0].signal,'text_periodic_loop')
})
test('11: ordinary long thought is not itself proof of a loop',()=>{
 assert.equal(periodicTail('normal narrative '.repeat(5)),null)
})
test('12: long silence is a low-confidence observation only',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 const a=o.observe({kind:'tick',sessionId:sid,turnId:'T1',at:at+121000})
 assert.equal(a.length,1);assert.equal(a[0].confidence,'low')
 assert.equal(hint({signal:a[0],currentSessionId:sid,currentTurnId:'T1',
   authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true}).ok,false)
})
test('13: good tool-loop signal yields a short one-shot model hint',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);const signal=call(o)[0]
 const r=hint({signal,currentSessionId:sid,currentTurnId:'T1',authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true})
 assert.equal(r.ok,true)
 assert.match(r.text,/停止机械轮询/)
 assert.equal(r.sourceRefs[0],signal.sourceRef)
 assert.equal(r.proposalOnly,undefined)
})
test('14: pending tool call blocks feedback until safe boundary',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);const signal=call(o)[0]
 assert.equal(hint({signal,currentSessionId:sid,currentTurnId:'T1',
 authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true,pendingToolCall:true}).reason,'unsafe_boundary')
})
test('15: no authorization means no cross-turn injected hint',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);const signal=call(o)[0]
 assert.equal(hint({signal,currentSessionId:sid,currentTurnId:'T1',
 authorize:false,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true}).reason,'not_authorized')
})
test('16: wrong target session cannot receive the signal',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);const signal=call(o)[0]
 assert.equal(hint({signal,currentSessionId:other,currentTurnId:'T1',
 authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true}).reason,'wrong_session_or_turn')
})
test('17: old turn cannot reuse a recovered diagnostic',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);const signal=call(o)[0]
 assert.equal(hint({signal,currentSessionId:sid,currentTurnId:'T2',
 authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true}).reason,'wrong_session_or_turn')
})
test('18: same diagnostic cannot be injected twice',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);const signal=call(o)[0]
 assert.equal(hint({signal,currentSessionId:sid,currentTurnId:'T1',
 authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true,alreadyDelivered:[signal.diagnosticId]}).reason,'already_delivered')
})
test('19: invalid signal source or non-proposal signal cannot inject',()=>{
 const s={kind:'signal',confidence:'high',signal:'text_periodic_loop',
 sessionId:sid,turnId:'T1',sourceRef:'',diagnosticId:'diag-1',proposalOnly:true}
 assert.equal(hint({signal:s,currentSessionId:sid,currentTurnId:'T1',
 authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true}).reason,'unverified_diagnostic')
})
test('20: observer at turn end never performs actions',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o);call(o)
 const all=o.observe({kind:'turn_end',sessionId:sid,turnId:'T1',at})
 assert.equal(all[0].proposalOnly,true)
 assert.equal(call(o).length,0)
})

test('21: non-committed tool calls are not evidence of a loop',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 for(let i=0;i<4;i++)assert.equal(o.observe({kind:'tool_call',sessionId:sid,
   turnId:'T1',toolName:'bash',callSignature:'ssh status',
   eventId:'uncommitted-'+i}).length,0)
})
test('22: replayed committed event is counted exactly once',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 for(let i=0;i<5;i++)o.observe({kind:'tool_call',sessionId:sid,
   turnId:'T1',toolName:'bash',callSignature:'ssh status',
   eventId:'seq-1',committed:true})
 assert.deepEqual(o.observe({kind:'turn_end',sessionId:sid,turnId:'T1'}),[])
})
test('23: a false progress flag without independently verified ref does not reset',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 call(o);call(o)
 o.observe({kind:'tool_result',sessionId:sid,turnId:'T1',
   committed:true,eventId:'result-unverified',progressVerified:true})
 assert.equal(call(o).length,1)
})
test('24: bounded cache rejects signals after 256 committed events per turn',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 for(let i=0;i<256;i++)o.observe({kind:'tool_call',sessionId:sid,turnId:'T1',
   toolName:'bash',callSignature:'distinct-'+i,committed:true,eventId:'event-'+i})
 for(let i=256;i<260;i++)assert.equal(o.observe({kind:'tool_call',
   sessionId:sid,turnId:'T1',toolName:'bash',callSignature:'new-event',
   committed:true,eventId:'event-'+i}).length,0)
})
test('25: pending detached job prevents model correction even at next pre-step',()=>{
 const signal={kind:'signal',confidence:'high',signal:'repeated_tool_without_progress',
   sessionId:sid,turnId:'T1',diagnosticId:'sg-test',
   sourceRef:'turn:'+sid+'/T1/stallguard:a',proposalOnly:true,
   evidence:{repeatCount:3}}
 assert.equal(hint({signal,currentSessionId:sid,currentTurnId:'T1',authorize:true,
 safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:false,ephemeralVerified:true,
 detachedJobActive:true}).reason,'unsafe_boundary')
})
test('26: active native reminder blocks duplicate StallGuard model prompt',()=>{
 const signal={kind:'signal',confidence:'high',signal:'repeated_tool_without_progress',
   sessionId:sid,turnId:'T1',diagnosticId:'sg-test',
   sourceRef:'turn:'+sid+'/T1/stallguard:a',proposalOnly:true,
   evidence:{repeatCount:3}}
 assert.equal(hint({signal,currentSessionId:sid,currentTurnId:'T1',authorize:true,
 safeBoundary:true,acceptedPreStep:true,turnOpen:true,nativeReminderActive:true})
 .reason,'native_reminder_collision_not_cleared')
})
test('27: bare Host full UUID can carry a same-turn signal',()=>{
 const bare=sid.slice('session-'.length)
 const o=observer();o.observe({kind:'turn_start',sessionId:bare,turnId:'T1',at})
 for(let i=0;i<3;i++) {
  const signals=o.observe({kind:'tool_call',sessionId:bare,turnId:'T1',at,
    toolName:'bash',callSignature:'ssh status',eventId:'bare-'+i,committed:true})
  if(i===2)assert.equal(signals[0].sessionId,bare)
 }
})

test('28: duplicated stream revision does not create an artificial loop',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 for(let i=0;i<10;i++)assert.equal(o.observe({kind:'text',
   sessionId:sid,turnId:'T1',at,text:'abcXY'.repeat(45),
   streamAttemptId:'attempt-A',streamRevision:1,isStreamDelta:true}).length,
   i===0?1:0)
})
test('29: full snapshots are excluded from detector input until host makes deltas',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 const a=o.observe({kind:'text',sessionId:sid,turnId:'T1',at,
   text:'abcdef'.repeat(50),streamAttemptId:'a',streamRevision:1,isStreamDelta:false})
 assert.deepEqual(a,[])
})
test('30: unverified persistent plugin context cannot be treated as one-shot',()=>{
 const signal={kind:'signal',confidence:'high',signal:'text_periodic_loop',
  sessionId:sid,turnId:'T1',diagnosticId:'id-1',
  sourceRef:'turn:'+sid+'/T1/diagnostic:1',proposalOnly:true,
  evidence:{periodChars:5,repeatedChars:200}}
 assert.equal(hint({signal,currentSessionId:sid,currentTurnId:'T1',
 authorize:true,safeBoundary:true,acceptedPreStep:true,turnOpen:true,
 nativeReminderActive:false,ephemeralVerified:false}).reason,'ephemeral_delivery_not_verified')
})
test('31: a new streamed attempt resets the old text tail',()=>{
 const o=observer();o.observe({kind:'turn_start',sessionId:sid,turnId:'T1',at})
 o.observe({kind:'text',sessionId:sid,turnId:'T1',text:'abcXY'.repeat(20),
   streamAttemptId:'a',streamRevision:1,isStreamDelta:true})
 const r=o.observe({kind:'text',sessionId:sid,turnId:'T1',text:'abcXY'.repeat(20),
   streamAttemptId:'b',streamRevision:1,isStreamDelta:true})
 assert.deepEqual(r,[])
})

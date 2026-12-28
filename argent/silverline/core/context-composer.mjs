/**
 * SILVERLINE Turn Context Composer — atomic derived context plan, independent of Host.
 *
 * Regular sources: current Focus (+ associated Working State), recalled
 * memory, and bounded peripheral awareness of recent unindexed events.
 * Stallscan is NOT a regular source or reserved budget. SILVERLINE StallGuard
 * may contribute a small, verified, one-shot recovery hint, and only at
 * a safe model continuation boundary.
 *
 * This produces a plan, not an injection or delivery acknowledgement.
 */
export const COMPOSER_VERSION = '0.5.0'
const MAX_TOTAL = 12000
const CAPS = Object.freeze({focus:1100,related:1250,work:950,recall:3500,peripheral:650,stallguard:330})
const normalize=s=>String(s??'').replace(/\s+/g,' ').trim()
const shape=x=>x&&typeof x==='object'&&x.authorized===true
  &&typeof x.text==='string'&&x.text.trim()

export function composeTurnContext({
  recall=null, focus=null, relatedFocus=null, working=null, peripheral=null, stallguard=null,
  totalChars=5200, currentSessionId='', currentTurnId=null,
}={}){
  const max=Number.isSafeInteger(totalChars)?Math.max(0,Math.min(MAX_TOTAL,totalChars)):5200
  const discarded=[]
  const accepted=[]
  const seenText=new Set()
  let used=0
  const tryAdd=(kind,item,cap)=>{
    if(!shape(item)){if(item)discarded.push([kind,'unverified_or_empty']);return false}
    const text=item.text.trim()
    const refs=Array.isArray(item.sourceRefs)?item.sourceRefs
      .filter(x=>typeof x==='string'&&x.length>0).slice(0,8):[]
    if(kind!=='stallguard'&&refs.length===0){discarded.push([kind,'missing_source']);return false}
    if(text.length>cap){discarded.push([kind,'source_too_long']);return false}
    if(text.length+used>max){discarded.push([kind,'total_budget']);return false}
    const normalized=normalize(text)
    // A task anchor and a curated working update may cite the same source
    // while carrying different information. Shared provenance alone is not
    // enough to discard an independently meaningful projection.
    if(seenText.has(normalized)){
      discarded.push([kind,'duplicate_content']);return false
    }
    accepted.push({kind,text,sourceRefs:refs,
      ...(kind==='focus'&&item.revisionKey?{revisionKey:item.revisionKey}:{}),
      ...(kind==='work'&&item.revisionKey?{revisionKey:item.revisionKey}:{}),
      ...(kind==='peripheral'?{deliveryKeys:item.deliveryKeys??[]}:{}),
      ...(kind==='stallguard'?{diagnosticId:item.diagnosticId}:{}),
    })
    used+=text.length
    seenText.add(normalized)
    return true
  }
  const p=peripheral&&peripheral.reason==='new_cross_room_activity' &&
    peripheral.schema==='silverline.peripheral-awareness.v0' &&
    Array.isArray(peripheral.sourceRefs)&&peripheral.sourceRefs.length>0 &&
    Array.isArray(peripheral.deliveryKeys)&&peripheral.deliveryKeys.length>0
    ? {authorized:true,text:peripheral.block,sourceRefs:peripheral.sourceRefs,
        deliveryKeys:peripheral.deliveryKeys}:null
  // Exceptional recovery feedback gets no fixed slot: a signal either exists
  // for the current turn at an approved boundary, or consumes exactly zero.
  const guardOk=stallguard?.authorized===true&&stallguard?.evidenceVerified===true
    && stallguard?.confidence==='high'&&stallguard?.safeBoundary===true
    && stallguard?.acceptedPreStep===true&&stallguard?.turnOpen===true
    && stallguard?.nativeReminderActive===false
    && stallguard?.ephemeralVerified===true
    && stallguard?.detachedJobActive!==true
    && stallguard?.pendingToolCall!==true
    && stallguard?.sessionId===currentSessionId
    && currentTurnId!=null&&String(stallguard?.turnId)===String(currentTurnId)
    &&typeof stallguard?.diagnosticId==='string' && stallguard.diagnosticId.length>0
    &&Array.isArray(stallguard?.sourceRefs) && stallguard.sourceRefs.length>0
  let guard=null
  if(guardOk){
    guard={authorized:true,text:String(stallguard.text??''),sourceRefs:stallguard.sourceRefs,
      diagnosticId:stallguard.diagnosticId}
    if(guard.text.length>CAPS.stallguard)guard=null
  }else if(stallguard)discarded.push(['stallguard','no_verified_high_confidence_safe_boundary'])
  // Reserve bytes ONLY for actionable, verified exceptional feedback and
  // source-attested new peripheral activity; not for empty stallscan.
  const guardReserve=guard?guard.text.length:0
  const pReserve=p&&p.text.length<=CAPS.peripheral?p.text.length:0
  const regularBudget=Math.max(0,max-guardReserve-pReserve)
  // Current room scope precedes retrieved memories, which cannot become a
  // newer instruction. Topic and task remain distinct in focus text.
  const f=focus&&shape(focus)?focus:null
  // This is the existing Focus Router's curated same-task/dependency/shared
  // file notice, not raw cross-room dialogue and not another capability.
  // It requires a verified current-room task anchor and matching ownership.
  const r=relatedFocus&&relatedFocus.authorized===true
    &&relatedFocus.sourceVerified===true
    &&relatedFocus.sourceKind==='focus-router-v16'
    &&relatedFocus.sessionId===currentSessionId
    &&typeof f?.taskId==='string'&&f.taskId.length>0
    &&relatedFocus.taskId===f.taskId
    &&Number.isSafeInteger(relatedFocus.notices)&&relatedFocus.notices>0
    &&Array.isArray(relatedFocus.sourceRefs)&&relatedFocus.sourceRefs.length>0
    ?relatedFocus:null
  if(relatedFocus&&!r)discarded.push(['focus-related','unverified_relation_or_anchor'])
  const w=working&&shape(working)?working:null
  let regularUsed=0
  for(const [kind,item,cap] of [
    ['focus',f,CAPS.focus],['focus-related',r,CAPS.related],
    ['work',w,CAPS.work],
    ['recall',recall,CAPS.recall],
  ]){
    const remaining=regularBudget-regularUsed
    if(item&&item.text.trim().length<=remaining){
      if(tryAdd(kind,item,Math.min(cap,remaining)))regularUsed+=item.text.trim().length
    }else if(item)discarded.push([kind,'regular_budget'])
  }
  if(p)tryAdd('peripheral',p,CAPS.peripheral)
  if(guard)tryAdd('stallguard',guard,CAPS.stallguard)
  // Rejected peripheral/guard reserves are not counted as injected bytes.
  if(used>max)throw Error('context_v163_budget_invariant')
  return {version:COMPOSER_VERSION,selected:accepted,discarded,
    usedChars:used,totalChars:max,remainingChars:max-used,
    regularSourceKinds:['focus','focus-related','work','recall','peripheral'],
    logicalGroups:['focus+work','recall','peripheral'],
    emergencyInjected:accepted.some(x=>x.kind==='stallguard'),
    hasStallscanSlot:false,
  }
}

export { composeTurnContext as composeContextV163 };

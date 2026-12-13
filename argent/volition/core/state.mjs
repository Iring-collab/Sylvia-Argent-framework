// VOLITION R2: portable life-state and feedback, NOT a task/goal driver.
// Inputs marked as source, native evidence, archive or control are supplied by trusted host adapters.
// Pure transitions do not authenticate callers, execute tools, issue grants or meter costs.
const STATUSES = ["open","dormant","released"];
const SOURCES = ["experience","interest","environment","observation","artifact","reflection","discovery"];
const OUTCOMES = ["rest","reflection","performed","failed","unknown"];

function must(ok,code){if(!ok)throw new Error(code)}

function nat(x){return Number.isSafeInteger(x)&&x>=0}

function str(x,max=2048){return typeof x==="string"&&x.trim().length>0&&x.length<=max}

function obj(x){return x!==null&&typeof x==="object"&&!Array.isArray(x)}

function copy(x){return JSON.parse(JSON.stringify(x))}

function same(a,b){return JSON.stringify(a)===JSON.stringify(b)}

function byId(a,id){return a.find(x=>x.id===id)}

function unique(a,max){return Array.isArray(a)&&a.length<=max&&a.every(x=>obj(x)&&str(x.id))&&new Set(a.map(x=>x.id)).size===a.length}

function refList(xs){return Array.isArray(xs)&&xs.length>0&&xs.length<=16&&xs.every(x=>str(x))&&new Set(xs).size===xs.length}

function nullableRef(x){return x===null||str(x)}

function waitConsumed(s,i){return i.consumedWaitRevision===i.revision}
function validWait(w){return w===null||(obj(w)&&((w.kind==="time"&&nat(w.at)&&Object.keys(w).length===2)||(w.kind==="event"&&str(w.ref)&&Object.keys(w).length===2)))}

function change(s,expected,fn){validateState(s);must(expected===s.revision,"revision-conflict");const n=copy(s),result=fn(n);if(result?.unchanged)return{state:s,result};n.revision++;validateState(n);return{state:n,result}}

function readIntent(s,id){const i=byId(s.intentions,id);must(i,"unknown-intention");return i}

function sourceRefs(refs,catalog){must(refList(refs)&&Array.isArray(catalog)&&refs.every(ref=>catalog.some(x=>x.ref===ref&&SOURCES.includes(x.kind)&&x.allowed===true)),"unverified-motivation-source")}

function normalizeOpportunity(o,now){
 must(obj(o)&&str(o.id)&&str(o.sourceRef)&&["idle","time","event","observation","result"].includes(o.kind)&&nat(now)&&nat(o.observedAt)&&nat(o.expiresAt)&&o.observedAt<=now&&now<o.expiresAt&&nullableRef(o.intentionId??null)&&(o.intentionId==null?o.intentionRevision==null:nat(o.intentionRevision)),"invalid-or-expired-opportunity");
 return{id:o.id,kind:o.kind,sourceRef:o.sourceRef,observedAt:o.observedAt,expiresAt:o.expiresAt,intentionId:o.intentionId??null,intentionRevision:o.intentionRevision??null}
}

export function createState(ownerEpoch=1){must(nat(ownerEpoch)&&ownerEpoch>0,"bad-owner");return{schemaVersion:2,revision:0,ownerEpoch,pauseEpoch:0,paused:false,intentions:[],opportunities:[],feedback:[],methods:[]}}

export function validateState(s){
 must(s?.schemaVersion===2&&nat(s.revision)&&nat(s.ownerEpoch)&&s.ownerEpoch>0&&nat(s.pauseEpoch)&&typeof s.paused==="boolean","bad-state-version-or-header");
 must(unique(s.intentions,256)&&unique(s.opportunities,2048)&&unique(s.feedback,2048)&&unique(s.methods,256),"bad-state-collections");
 for(const i of s.intentions)must(nat(i.revision)&&(i.consumedWaitRevision===null||nat(i.consumedWaitRevision)&&i.consumedWaitRevision<=i.revision)&&str(i.theme,512)&&str(i.reason,1024)&&STATUSES.includes(i.status)&&refList(i.sources)&&validWait(i.wait)&&nullableRef(i.continuationRef)&&nat(i.createdAt)&&nat(i.updatedAt),"bad-intention");
 for(const o of s.opportunities)must(str(o.sourceRef)&&["idle","time","event","observation","result"].includes(o.kind)&&nat(o.observedAt)&&nat(o.expiresAt)&&nat(o.acceptedAt)&&o.observedAt<=o.acceptedAt&&o.acceptedAt<o.expiresAt&&nullableRef(o.intentionId)&&(o.intentionId===null?o.intentionRevision===null:nat(o.intentionRevision))&&nat(o.pauseEpoch)&&nullableRef(o.nativeRef),"bad-opportunity");
 for(const f of s.feedback)must(str(f.opportunityId)&&!!byId(s.opportunities,f.opportunityId)&&OUTCOMES.includes(f.outcome)&&str(f.evidenceRef)&&nat(f.observedAt)&&nullableRef(f.nativeRef)&&(f.methodUse===null||obj(f.methodUse)),"bad-feedback");
 for(const m of s.methods)must(str(m.scope)&&str(m.baselineRef)&&str(m.candidateRef)&&str(m.evaluation)&&str(m.baselineEvidenceId)&&nat(m.revision)&&["trial","adopted","withdrawn"].includes(m.status)&&nullableRef(m.resultEvidenceId),"bad-method");
 return s
}

export function applyIntention(s,cmd,catalog,now){
 must(obj(cmd)&&str(cmd.id)&&nat(now)&&["create","revise","release"].includes(cmd.kind),"bad-intention-command");
 return change(s,cmd.expectedRevision,n=>{
  let i=byId(n.intentions,cmd.id);
  if(cmd.kind==="create"){
   must(!i&&str(cmd.theme,512)&&str(cmd.reason,1024)&&validWait(cmd.wait??null)&&nullableRef(cmd.continuationRef??null),"bad-new-intention");sourceRefs(cmd.sources,catalog);
   if(cmd.continuationRef!=null)sourceRefs([cmd.continuationRef],catalog);
   i={id:cmd.id,revision:0,theme:cmd.theme,reason:cmd.reason,sources:copy(cmd.sources),status:"open",consumedWaitRevision:null,wait:copy(cmd.wait??null),continuationRef:cmd.continuationRef??null,createdAt:now,updatedAt:now};n.intentions.push(i)
  }else{
   must(i&&i.revision===cmd.intentionRevision&&i.status!=="released","stale-intention");
   if(cmd.kind==="release"){i.status="released";i.wait=null}
   else{
    if(cmd.theme!==undefined){must(str(cmd.theme,512),"bad-theme");i.theme=cmd.theme}
    if(cmd.reason!==undefined){must(str(cmd.reason,1024),"bad-reason");i.reason=cmd.reason}
    if(cmd.sources!==undefined){sourceRefs(cmd.sources,catalog);i.sources=copy(cmd.sources)}
    if(cmd.status!==undefined){must(["open","dormant"].includes(cmd.status),"bad-intention-status");i.status=cmd.status}
    if(cmd.wait!==undefined){must(validWait(cmd.wait),"bad-wait");i.wait=copy(cmd.wait)}
    if(cmd.continuationRef!==undefined){must(nullableRef(cmd.continuationRef),"bad-continuation");if(cmd.continuationRef!==null)sourceRefs([cmd.continuationRef],catalog);i.continuationRef=cmd.continuationRef}
   }
   const consumed=i.consumedWaitRevision===i.revision;
   i.revision++;i.updatedAt=now;
   // Only explicit new waiting conditions rearm a consumed opportunity.
   if(consumed&&cmd.wait===undefined)i.consumedWaitRevision=i.revision
  }return{intention:copy(i)}
 })
}

export function setPaused(s,expected,paused){must(typeof paused==="boolean","bad-control");return change(s,expected,n=>{if(n.paused===paused)return{unchanged:true};n.paused=paused;n.pauseEpoch++;return{paused,pauseEpoch:n.pauseEpoch}})}

export function nextWake(s){validateState(s);if(s.paused)return null;const t=s.intentions.filter(i=>i.status==="open"&&i.wait?.kind==="time"&&!waitConsumed(s,i)).map(i=>i.wait.at);return t.length?Math.min(...t):null}

export function dueIntentions(s,now,eventRefs=[]){validateState(s);must(nat(now)&&Array.isArray(eventRefs),"bad-time-or-events");return s.paused?[]:s.intentions.filter(i=>i.status==="open"&&!waitConsumed(s,i)&&(i.wait?.kind==="time"&&i.wait.at<=now||i.wait?.kind==="event"&&eventRefs.includes(i.wait.ref))).map(i=>({id:i.id,revision:i.revision,wait:copy(i.wait)}))}

export function admitOpportunity(s,o,expected,now){
 const item=normalizeOpportunity(o,now);
 return change(s,expected,n=>{
  const prior=byId(n.opportunities,item.id);
  if(prior){must(Object.keys(item).every(k=>same(item[k],prior[k])),"opportunity-key-conflict");return{unchanged:true,duplicate:true,nativeRef:prior.nativeRef}}
  must(!n.paused,"autonomy-paused");
  if(item.intentionId!==null){
   const i=readIntent(n,item.intentionId);must(i.status==="open"&&i.revision===item.intentionRevision,"stale-intention");
   if(i.wait?.kind==="time")must(item.kind==="time"&&now>=i.wait.at,"intention-not-due");
   if(i.wait?.kind==="event")must(["event","observation","result"].includes(item.kind)&&item.sourceRef===i.wait.ref,"intention-waiting-event");
   if(i.wait!==null){must(!waitConsumed(n,i),"intention-wait-already-consumed");i.consumedWaitRevision=i.revision}
  }
  n.opportunities.push({...item,acceptedAt:now,pauseEpoch:n.pauseEpoch,nativeRef:null});return{admitted:true,opportunityId:item.id,pauseEpoch:n.pauseEpoch}
 })
}

export function linkNative(s,id,nativeRef,expected){must(str(nativeRef),"bad-native-reference");return change(s,expected,n=>{const o=byId(n.opportunities,id);must(o,"unknown-opportunity");if(o.nativeRef!==null){must(o.nativeRef===nativeRef,"native-reference-conflict");return{unchanged:true}}o.nativeRef=nativeRef;return{nativeRef}})}

export function mayBegin(s,id,now){validateState(s);const o=byId(s.opportunities,id);if(!o||s.paused||!nat(now)||now>=o.expiresAt||o.pauseEpoch!==s.pauseEpoch||s.feedback.some(f=>f.opportunityId===id))return false;if(o.intentionId===null)return true;const i=byId(s.intentions,o.intentionId);return !!i&&i.status==="open"&&i.revision===o.intentionRevision}

export function recordFeedback(s,f,expected,now){
 must(obj(f)&&str(f.id)&&str(f.opportunityId)&&OUTCOMES.includes(f.outcome)&&str(f.evidenceRef)&&nat(f.observedAt)&&nat(now)&&f.observedAt<=now&&nullableRef(f.nativeRef??null),"bad-feedback");
 return change(s,expected,n=>{
  const o=byId(n.opportunities,f.opportunityId);must(o&&f.observedAt>=o.acceptedAt,"unknown-or-old-opportunity");
  if(["performed","failed","unknown"].includes(f.outcome))must(str(f.nativeRef)&&o.nativeRef===f.nativeRef,"native-evidence-required");
  if(f.nativeRef!=null)must(o.nativeRef===f.nativeRef,"native-reference-mismatch");
  let use=null;
  if(f.methodUse!=null){const u=f.methodUse,m=u.id==null?null:byId(n.methods,u.id);must(str(u.usedRef)&&str(u.scope)&&str(u.proofRef)&&["performed","failed"].includes(f.outcome)&&(u.id==null?u.revision==null:!!m&&nat(u.revision)&&u.revision<=m.revision&&u.scope===m.scope&&[m.baselineRef,m.candidateRef].includes(u.usedRef)),"bad-method-use-evidence");use={id:u.id??null,revision:u.revision??null,scope:u.scope,usedRef:u.usedRef,proofRef:u.proofRef}}
  const item={id:f.id,opportunityId:f.opportunityId,outcome:f.outcome,evidenceRef:f.evidenceRef,observedAt:f.observedAt,nativeRef:f.nativeRef??null,methodUse:use};
  const prior=byId(n.feedback,f.id);if(prior){must(same(prior,item),"feedback-id-conflict");return{unchanged:true,duplicate:true}}
  // Native host is the evidence authority. Historical results may arrive after pause/release.
  n.feedback.push(item);return{feedback:copy(item)}
 })
}

export function maintenanceCandidates(observations,now){
 must(Array.isArray(observations)&&nat(now),"bad-observations");const latest=new Map();
 for(const o of observations){must(obj(o)&&str(o.incidentRef)&&nat(o.revision)&&str(o.evidenceRef)&&nat(o.observedAt)&&nat(o.expiresAt)&&o.observedAt<=now&&o.expiresAt>o.observedAt&&["open","handling","resolved","unknown"].includes(o.status),"bad-observation");
 const p=latest.get(o.incidentRef);if(!p||o.revision>p.revision)latest.set(o.incidentRef,o);else if(o.revision===p.revision)must(same(p,o),"observation-revision-conflict")}
 return [...latest.values()].filter(o=>o.status==="open"&&o.expiresAt>now&&o.autoHandling!==true).map(o=>({incidentRef:o.incidentRef,revision:o.revision,evidenceRef:o.evidenceRef,observedAt:o.observedAt,expiresAt:o.expiresAt}))
}

export function proposeMethod(s,p,expected){
 must(obj(p)&&str(p.id)&&str(p.scope)&&str(p.baselineRef)&&str(p.candidateRef)&&p.baselineRef!==p.candidateRef&&str(p.evaluation)&&str(p.baselineEvidenceId),"bad-method");
 return change(s,expected,n=>{must(!byId(n.methods,p.id)&&!n.methods.some(m=>m.scope===p.scope&&m.status==="trial"),"method-trial-exists");const f=byId(n.feedback,p.baselineEvidenceId);const current=activeMethods(n,p.scope)[0];must(!current||current.useRef===p.baselineRef,"baseline-method-not-current");must(f&&["performed","failed"].includes(f.outcome)&&f.methodUse?.scope===p.scope&&f.methodUse.usedRef===p.baselineRef,"baseline-evidence-required");
 n.methods.push({id:p.id,scope:p.scope,baselineRef:p.baselineRef,candidateRef:p.candidateRef,evaluation:p.evaluation,baselineEvidenceId:p.baselineEvidenceId,revision:0,status:"trial",resultEvidenceId:null});return{methodId:p.id}})
}

export function resolveMethod(s,p,expected){
 must(obj(p)&&["adopted","withdrawn"].includes(p.status)&&str(p.reason,1024),"bad-method-resolution");
 return change(s,expected,n=>{const m=byId(n.methods,p.id);must(m?.status==="trial"&&m.revision===p.methodRevision,"stale-method");const f=byId(n.feedback,p.resultEvidenceId),base=byId(n.feedback,m.baselineEvidenceId);
 must(f&&base&&f.id!==base.id&&f.opportunityId!==base.opportunityId&&f.observedAt>=base.observedAt&&["performed","failed"].includes(f.outcome)&&f.methodUse?.id===m.id&&f.methodUse.revision===m.revision&&f.methodUse.scope===m.scope&&f.methodUse.usedRef===m.candidateRef,"actual-method-use-required");
 m.status=p.status;m.resultEvidenceId=f.id;m.reason=p.reason;m.revision++;return{method:copy(m)}})
}

export function activeMethods(s,scope){validateState(s);const latest=s.methods.filter(m=>m.scope===scope).at(-1);if(!latest)return[];return[{id:latest.id,revision:latest.revision,scope:latest.scope,useRef:latest.status==="withdrawn"?latest.baselineRef:latest.candidateRef,status:latest.status}]}

export function compactArchived(s,p,expected,now){
 must(obj(p)&&str(p.archiveRef)&&Array.isArray(p.opportunityIds)&&nat(now),"bad-archive");
 return change(s,expected,n=>{const ids=new Set(p.opportunityIds);const methods=new Set(p.methodIds??[]),intentions=new Set(p.intentionIds??[]);
 for(const id of methods){const m=byId(n.methods,id);must(m&&m.status!=="trial"&&n.methods.filter(x=>x.scope===m.scope).at(-1).id!==id,"method-still-active");must(!n.feedback.some(f=>f.methodUse?.id===id&&!ids.has(f.opportunityId)),"method-evidence-still-referenced")}
 n.methods=n.methods.filter(m=>!methods.has(m.id));
 for(const id of intentions){const i=byId(n.intentions,id);must(i?.status==="released"&&!n.opportunities.some(o=>o.intentionId===id&&!ids.has(o.id)),"intention-still-referenced")}
 n.intentions=n.intentions.filter(i=>!intentions.has(i.id));
 for(const id of ids){const o=byId(n.opportunities,id);must(o&&now>=o.expiresAt&&n.feedback.some(f=>f.opportunityId===id&&f.outcome!=="unknown"),"opportunity-not-archivable");must(!n.methods.some(m=>n.feedback.some(f=>f.opportunityId===id&&(f.id===m.baselineEvidenceId||f.id===m.resultEvidenceId))),"method-evidence-in-use")}
 n.feedback=n.feedback.filter(f=>!ids.has(f.opportunityId));n.opportunities=n.opportunities.filter(o=>!ids.has(o.id));return{archiveRef:p.archiveRef,removed:ids.size,methodsRemoved:methods.size,intentionsRemoved:intentions.size}})
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createState, validateState, applyIntention, setPaused, nextWake, dueIntentions,
  admitOpportunity, linkNative, mayBegin, recordFeedback, maintenanceCandidates,
  proposeMethod, resolveMethod, activeMethods, compactArchived } from '../core/state.mjs';
import { composeActivityContext, projectState } from '../core/context.mjs';
import { openStore } from '../adapters/node-fs/store.mjs';

const N=1000;
const catalog=[{ref:'source:art',kind:'experience',allowed:true},
  {ref:'source:denied',kind:'experience',allowed:false},
  {ref:'task:cancelled',kind:'userTask',allowed:true}];
const create=(s,id,wait=null)=>applyIntention(s,{id,kind:'create',expectedRevision:s.revision,
  theme:'Art '+id,reason:'Explore an unfamiliar technique',sources:['source:art'],wait},catalog,N).state;
const revise=(s,id,extra)=>applyIntention(s,{id,kind:'revise',expectedRevision:s.revision,
  intentionRevision:s.intentions.find(i=>i.id===id).revision,...extra},catalog,N).state;
const op=(id,extra={})=>({id,kind:'idle',sourceRef:'source:art',observedAt:N,expiresAt:5000,...extra});
const admit=(s,o,now=N)=>admitOpportunity(s,o,s.revision,now).state;
const link=(s,id)=>linkNative(s,id,'native:'+id,s.revision).state;
const feedback=(s,id,extra={})=>recordFeedback(s,{id:'result:'+id,opportunityId:id,
  outcome:'performed',evidenceRef:'artifact:'+id,observedAt:N+1,nativeRef:'native:'+id,...extra},s.revision,N+2).state;
const action=(s,id,extra={})=>feedback(link(admit(s,op(id)),id),id,extra);
const canRead=()=>true;
const context=(s,extra={})=>composeActivityContext(s,{opportunityId:'idle',now:N,
  sources:catalog,observations:[],methodScopes:[],capabilityRefs:['native:art'],...extra},canRead);

test('idle opportunity without task or intention; rest is a valid outcome',()=>{
  const initial=createState(),s=admit(initial,op('idle'));
  assert.equal(s.intentions.length,0);assert.equal(context(s).intentions.length,0);
  const r=feedback(s,'idle',{outcome:'rest',nativeRef:null,evidenceRef:'native:rest'});
  assert.equal(r.feedback[0].outcome,'rest');assert.equal(mayBegin(r,'idle',N+2),false);
  assert.equal(initial.opportunities.length,0);
});
test('interest has no completion conditions; source and cancellation boundary enforced',()=>{
  const s=create(createState(),'a');assert.equal(s.intentions[0].theme,'Art a');
  assert.equal('expectedOutcome' in s.intentions[0],false);
  for(const ref of ['source:denied','task:cancelled','invented']){
    assert.throws(()=>applyIntention(s,{id:'b',kind:'create',expectedRevision:s.revision,
      theme:'b',reason:'b',sources:[ref]},catalog,N),/unverified-motivation-source/);
  }
});
test('independent time/event waits and consumed waits do not wake repeatedly',()=>{
  let s=create(create(createState(),'a',{kind:'time',at:2000}),'b',{kind:'event',ref:'source:event'});
  assert.equal(nextWake(s),2000);
  assert.deepEqual(dueIntentions(s,2000,['source:event']).map(i=>i.id),['a','b']);
  const a=op('a-time',{kind:'time',intentionId:'a',intentionRevision:0});
  s=admit(s,a,2000);assert.equal(nextWake(s),null);
  assert.equal(mayBegin(s,'a-time',2000),true);
  assert.throws(()=>admit(s,{...a,id:'second'},2000),/intention-wait-already-consumed/);
  assert.deepEqual(dueIntentions(s,2001,['source:event']).map(i=>i.id),['b']);
  s=revise(s,'a',{wait:{kind:'time',at:3000}});assert.equal(nextWake(s),3000);
});
test('duplicate stable opportunity no second admission; expired and changed source rejected',()=>{
  const o=op('idle'),s=admit(createState(),o);
  assert.equal(admitOpportunity(s,o,s.revision,N).result.duplicate,true);
  assert.throws(()=>admit(s,{...o,sourceRef:'another'}),/opportunity-key-conflict/);
  assert.throws(()=>admit(s,op('expired'),5000),/invalid-or-expired/);
});
test('pause invalidates old opportunity but late native feedback remains factual',()=>{
  let s=link(admit(createState(),op('idle')),'idle');
  s=setPaused(s,s.revision,true).state;
  assert.equal(mayBegin(s,'idle',N),false);
  assert.throws(()=>admit(s,op('new')),/autonomy-paused/);
  s=feedback(s,'idle');assert.equal(s.feedback[0].outcome,'performed');
  s=setPaused(s,s.revision,false).state;assert.equal(mayBegin(s,'idle',N+2),false);
});
test('release does not resurrect on late signal; other interest continues',()=>{
  let s=create(create(createState(),'a'),'b');
  const o=op('a-idle',{intentionId:'a',intentionRevision:0});
  s=admit(s,o);
  s=applyIntention(s,{id:'a',kind:'release',expectedRevision:s.revision,intentionRevision:0},catalog,N).state;
  assert.equal(mayBegin(s,'a-idle',N),false);assert.equal(s.intentions[1].status,'open');
  assert.throws(()=>admit(s,{...o,id:'late'}),/stale-intention/);
});
test('native evidence required; unknown retained, real result later accepted',()=>{
  let s=admit(createState(),op('idle'));
  assert.throws(()=>feedback(s,'idle'),/native-evidence-required/);
  s=link(s,'idle');s=feedback(s,'idle',{outcome:'unknown',id:'unknown:idle'});
  s=feedback(s,'idle');assert.deepEqual(s.feedback.map(f=>f.outcome),['unknown','performed']);
  assert.equal(feedback(s,'idle').revision,s.revision);
  assert.throws(()=>feedback(s,'idle',{evidenceRef:'fake'}),/feedback-id-conflict/);
});
test('maintenance consumes latest real observation, not automatic repair already in progress',()=>{
  const base={incidentRef:'index',revision:1,evidenceRef:'pulse:1',observedAt:N,expiresAt:3000,status:'open'};
  assert.equal(maintenanceCandidates([base],N).length,1);
  assert.equal(maintenanceCandidates([base,{...base,revision:2,status:'resolved'}],N).length,0);
  assert.equal(maintenanceCandidates([{...base,autoHandling:true}],N).length,0);
  assert.equal(maintenanceCandidates([base],3000).length,0);
  assert.throws(()=>maintenanceCandidates([base,{...base,status:'resolved'}],N),/observation-revision-conflict/);
});
test('method trial requires actual baseline and later actual use; withdrawal restores baseline',()=>{
  let s=action(createState(),'baseline',{methodUse:{scope:'art',usedRef:'method:old',proofRef:'trace:old'}});
  const p={id:'trial',scope:'art',baselineRef:'method:old',candidateRef:'method:new',evaluation:'compare artifact',
    baselineEvidenceId:'result:baseline'};
  assert.throws(()=>proposeMethod(s,{...p,baselineRef:'wrong'},s.revision),/baseline-evidence-required/);
  s=proposeMethod(s,p,s.revision).state;
  assert.equal(activeMethods(s,'art')[0].useRef,'method:new');
  const resolve={id:'trial',methodRevision:0,status:'withdrawn',reason:'Comparison',resultEvidenceId:'result:baseline'};
  assert.throws(()=>resolveMethod(s,resolve,s.revision),/actual-method-use-required/);
  s=action(s,'candidate',{methodUse:{id:'trial',revision:0,scope:'art',usedRef:'method:new',proofRef:'trace:new'}});
  s=resolveMethod(s,{...resolve,resultEvidenceId:'result:candidate'},s.revision).state;
  assert.equal(activeMethods(s,'art')[0].useRef,'method:old');
});
test('adopted strategy is selected for later activities, unrelated scope unchanged',()=>{
  let s=action(createState(),'baseline',{methodUse:{scope:'art',usedRef:'old',proofRef:'trace:old'}});
  s=proposeMethod(s,{id:'trial',scope:'art',baselineRef:'old',candidateRef:'new',
    evaluation:'comparison',baselineEvidenceId:'result:baseline'},s.revision).state;
  s=action(s,'candidate',{methodUse:{id:'trial',revision:0,scope:'art',usedRef:'new',proofRef:'trace:new'}});
  s=resolveMethod(s,{id:'trial',methodRevision:0,status:'adopted',reason:'better',
    resultEvidenceId:'result:candidate'},s.revision).state;
  s=admit(s,op('idle'));
  assert.equal(context(s,{methodScopes:['art','audio']}).methods[0].useRef,'new');
  assert.equal(activeMethods(s,'audio').length,0);
});
test('cross-end view and activity context require audience-specific permission',()=>{
  let s=admit(create(createState(),'private'),op('idle'));
  const input={opportunityId:'idle',now:N,sources:catalog,observations:[],methodScopes:[],capabilityRefs:['art','secret']};
  const ctx=composeActivityContext(s,input,({kind,ref})=>kind!=='intention'&&ref!=='source:denied'&&ref!=='secret');
  assert.equal(ctx.intentions.length,0);assert.deepEqual(ctx.capabilityRefs,['art']);
  assert.ok(!ctx.sources.some(x=>x.ref==='source:denied'));
  assert.deepEqual(projectState(s,{asOf:N,canRead:()=>false}).intentions,[]);
  assert.equal('paused' in projectState(s,{asOf:N,canRead:()=>false}),false);
});
test('archive only actual settled expired opportunities; consumed wait survives archive',()=>{
  let s=create(createState(),'a',{kind:'time',at:N});
  s=admit(s,op('a-time',{kind:'time',intentionId:'a',intentionRevision:0}));
  assert.throws(()=>compactArchived(s,{archiveRef:'atlas:1',opportunityIds:['a-time']},s.revision,6000),/opportunity-not-archivable/);
  s=feedback(s,'a-time',{outcome:'rest',nativeRef:null});
  s=compactArchived(s,{archiveRef:'atlas:1',opportunityIds:['a-time']},s.revision,6000).state;
  assert.equal(s.opportunities.length,0);assert.equal(nextWake(s),null);
});
test('atomic store persists R2, CAS, unknown schema and lease fail closed',{skip:process.platform==='win32'&&'Requires POSIX directory ownership and modes. Run under Linux or WSL.'},t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'volition-r2-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let held=true;const store=openStore({directory:dir,ownerEpoch:1,assertOwner:()=>held});
  const s=store.init();store.transact(s.revision,x=>({state:create(x,'a')}));
  assert.equal(store.read().schemaVersion,2);assert.equal(store.read().intentions.length,1);
  assert.equal(store.inspectPrevious().revision,0);
  assert.throws(()=>store.transact(0,x=>({state:x})),/revision-conflict/);
  assert.throws(()=>validateState({...s,schemaVersion:1}),/bad-state-version/);
  held=false;assert.throws(()=>store.read(),/owner-lease-required/);
});

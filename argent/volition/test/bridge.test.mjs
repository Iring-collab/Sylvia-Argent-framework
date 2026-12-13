import test from 'node:test';
import assert from 'node:assert/strict';
import { activityBridge } from '../adapters/activity.mjs';
import { createState, applyIntention, admitOpportunity, nextWake, activeMethods } from '../core/state.mjs';

function fixture() {
  let state=createState(), now=1000, allow=true;
  const catalog=[{ref:'source:art',kind:'experience',allowed:true}];
  const store={read:()=>structuredClone(state),transact(rev,fn){
    if(rev!==state.revision)throw Error('revision-conflict');
    const out=fn(structuredClone(state));state=out.state;return out;
  }};
  const verify=async(kind,input)=>({allowed:allow&&input.trusted===true,value:input.value});
  const project=async()=>({canRead:()=>true,input:{sources:catalog,observations:[],methodScopes:['art'],capabilityRefs:['native:art']}});
  const b=activityBridge({store,verify,project,clock:()=>now});
  const packet=value=>({trusted:true,value});
  const op=(id,extra={})=>({id,kind:'idle',sourceRef:'source:art',observedAt:1000,expiresAt:5000,...extra});
  const cmd=(id,extra={})=>({id,kind:'create',expectedRevision:state.revision,theme:'Visual art',reason:'Curiosity',sources:['source:art'],...extra});
  const result=(id,extra={})=>({id:'result:'+id,opportunityId:id,nativeRef:'native:'+id,outcome:'performed',evidenceRef:'artifact:'+id,observedAt:now,...extra});
  async function activity(id,extra={}) {
    await b.prepare(packet(op(id)));await b.bind(packet({opportunityId:id,nativeRef:'native:'+id}));
    await b.feedback(packet(result(id,extra)));
  }
  return {b,store,packet,op,cmd,result,catalog,activity,deny:()=>{allow=false},advance:t=>{now=t}};
}

test('natural idle activity without a work goal; duplicate admission cannot launch again',async()=>{
  const f=fixture(),r=await f.b.prepare(f.packet(f.op('idle')));
  assert.equal(r.status,'prepared');assert.deepEqual(r.context.intentions,[]);
  assert.equal(f.b.mayStart('idle'),true);
  assert.equal((await f.b.prepare(f.packet(f.op('idle')))).status,'duplicate');
  await f.b.bind(f.packet({opportunityId:'idle',nativeRef:'native:idle'}));
  await f.b.feedback(f.packet(f.result('idle')));
  assert.equal(f.b.mayStart('idle'),false);
});
test('host boundary rejects model assertions of action and unauthorized control',async()=>{
  const f=fixture();await f.b.prepare(f.packet(f.op('idle')));
  await assert.rejects(f.b.feedback({trusted:false,value:f.result('idle')}),/host-evidence-required/);
  await assert.rejects(f.b.control({trusted:false,value:{paused:true,expectedRevision:1}}),/host-evidence-required/);
  assert.equal(f.store.read().feedback.length,0);
});
test('pause before native start; late verified feedback still recorded',async()=>{
  const f=fixture();await f.b.prepare(f.packet(f.op('idle')));
  await f.b.control(f.packet({paused:true,expectedRevision:f.store.read().revision}));
  assert.equal(f.b.mayStart('idle'),false);
  await f.b.bind(f.packet({opportunityId:'idle',nativeRef:'native:idle'}));
  await f.b.feedback(f.packet(f.result('idle')));
  assert.equal(f.store.read().feedback[0].outcome,'performed');
});
test('unauthorized projection cannot consume a waiting opportunity',async()=>{
  const f=fixture(),b=activityBridge({store:f.store,clock:()=>1000,
    verify:async(_,x)=>({allowed:true,value:x}),project:async()=>({canRead:()=>false,input:{sources:[],observations:[],methodScopes:[],capabilityRefs:[]}})});
  await assert.rejects(b.prepare(f.op('idle')),/opportunity-not-visible/);
  assert.equal(f.store.read().opportunities.length,0);
});
test('non-scheduling intention edit does not rearm a consumed wake',async()=>{
  const f=fixture();await f.b.intention(f.packet({command:f.cmd('a',{wait:{kind:'time',at:1000}}),catalog:f.catalog}));
  await f.b.prepare(f.packet(f.op('due',{kind:'time',intentionId:'a',intentionRevision:0})));
  await f.b.intention(f.packet({command:f.cmd('a',{kind:'revise',intentionRevision:0,reason:'Updated interest'}),catalog:f.catalog}));
  assert.equal(nextWake(f.store.read()),null);
});
test('method adoption uses subsequent native activity; current method is projected',async()=>{
  const f=fixture();await f.activity('baseline',{methodUse:{scope:'art',usedRef:'old',proofRef:'trace:old'}});
  await f.b.method(f.packet({kind:'propose',expectedRevision:f.store.read().revision,proposal:{id:'m',scope:'art',baselineRef:'old',candidateRef:'new',evaluation:'compare',baselineEvidenceId:'result:baseline'}}));
  const r=await f.b.prepare(f.packet(f.op('experiment')));
  assert.equal(r.context.methods[0].useRef,'new');
  await f.b.bind(f.packet({opportunityId:'experiment',nativeRef:'native:experiment'}));
  await f.b.feedback(f.packet(f.result('experiment',{methodUse:{id:'m',revision:0,scope:'art',usedRef:'new',proofRef:'trace:new'}})));
  await f.b.method(f.packet({kind:'resolve',expectedRevision:f.store.read().revision,proposal:{id:'m',methodRevision:0,status:'adopted',resultEvidenceId:'result:experiment',reason:'actual comparison'}}));
  assert.equal(activeMethods(f.store.read(),'art')[0].status,'adopted');
  assert.equal((await f.b.prepare(f.packet(f.op('later')))).context.methods[0].useRef,'new');
});
test('stale cross-end command does not overwrite newer state',async()=>{
  const f=fixture(),c=f.cmd('a');await f.b.prepare(f.packet(f.op('idle')));
  await assert.rejects(f.b.intention(f.packet({command:c,catalog:f.catalog})),/revision-conflict/);
  assert.equal(f.store.read().intentions.length,0);
});

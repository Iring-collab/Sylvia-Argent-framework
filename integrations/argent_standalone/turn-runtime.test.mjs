import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {SandboxHostBridge} from './host-bridge.mjs'
import {SandboxTurnRuntime} from './turn-runtime.mjs'

const codeRoot=fileURLToPath(new URL('../../',import.meta.url))
const sha=x=>createHash('sha256').update(x,'utf8').digest('hex')
const sid='12345678-1234-1234-1234-123456789abc'
const gateCode=[
  'import json,sys',
  'from argent.aegis.core.policy_runtime import HostAttestation,POLICY_VERSION,decide_release',
  'private=sys.argv[1]=="private"',
  'host=HostAttestation(trusted_runtime=True,source_authorized=True,policy_version=POLICY_VERSION,policy_source_verified=True,private_context_exposed=private,identity_verified=False,evidence_verified=True)',
  'decision=decide_release("protected" if private else "public",host)',
  'print(json.dumps({"allowed":decision.allowed,"reason":decision.reason}))',
].join('\n')
const gate=privateContext=>JSON.parse(execFileSync(process.env.P164_PYTHON||'python3',
  ['-c',gateCode,privateContext?'private':'public'],{cwd:codeRoot,encoding:'utf8'}))

test('non-Host turn: existing persona/context/MORPH/PULSE/AEGIS, durable native events and no replay',{skip:process.platform==='win32'&&'Requires POSIX directory ownership and modes. Run under Linux or WSL.'},async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'p164-turn-'))
  fs.writeFileSync(path.join(root,'.argent-host-fixture'),'p164-host-fixture-v1\n',{mode:0o600})
  const baselinePath=path.join(root,'baseline.json')
  const baseline=JSON.stringify({traits:Array.from({length:45},(_,i)=>({
    id:'S'+String(i+1).padStart(2,'0'),name:'fixture trait '+i,
    aggregate:{initial_value:40,desired:41}}))})
  fs.writeFileSync(baselinePath,baseline,{mode:0o600})
  const gov={}
  for(const name of ['persona','privacy_fence','interim_directives']){
    const text='synthetic '+name
    gov[name]={document:name,path:'fixture/'+name,text,sha256:sha(text)}
  }
  let bridge,runtime,calls=0,privateContext=false,allow=true
  const resolved=[]
  let clock=Date.now()
  const binding={hostId:'fixture-native-host',sessionId:sid}
  const services={
    readGovernance:()=>gov,
    room:()=>({sessionId:sid,trusted:true,scene:'private',routeProof:'mapped',
      titleRecord:{sessionId:sid,title:'synthetic room title',verified:true,authorized:true,
        sourceRef:'session:'+sid+'/title/1',readAtMs:clock}}),
    search:()=>({results:[{reference:'events:fixture-one',kind:'event'},
      {reference:'events:fixture-denied',kind:'event'}]}),
    authorizeRecall:c=>c.reference==='events:fixture-one',
    resolve:ref=>{resolved.push(ref);return {reference:ref,kind:'event',source_verified:true,
      source_sha256:sha('synthetic memory'),source_path:'argent/atlas/memory/events/fixture-one.json',
      content:'synthetic memory'}},
    baseline:()=>({path:baselinePath,sha256:sha(baseline)}),
    modelRoute:()=>({modelKey:'fixture-model',verified:false}),
    authorizeOutput:metadata=>{
      assert.equal(metadata.sessionId,sid)
      assert.ok(metadata.sourceRefs.includes('events:fixture-one'))
      assert.ok(metadata.historyRefs.every(r=>r.sha256&&r.nativeMessageId))
      return gate(privateContext)
    },
  }
  const model={async generate(request){
    calls++
    assert.equal(request.governance.length,3)
    assert.equal(request.governance[0].text,'synthetic persona')
    assert.ok(request.context.some(x=>x.kind==='focus'&&x.text.includes('synthetic room title')))
    assert.ok(request.context.some(x=>x.kind==='recall'&&x.text.includes('synthetic memory')))
    assert.ok(request.morph.core.text.includes('fixture trait 0'))
    assert.ok(request.morph.packet&&request.morph.packet.length<=400)
    if(request.turnId==='user-1'){
      for(let i=1;i<=3;i++){
        await request.observe({kind:'tool_call',toolName:'fixture-read',callSignature:'same committed read',
          nativeMessage:{sessionId:sid,messageId:'tool-'+i,seq:i,time:clock+i,
            role:'tool',text:'synthetic tool observation '+i}})
      }
    }
    return {text:'synthetic answer '+calls}
  }}
  const open=()=>{
    bridge=new SandboxHostBridge({dataRoot:root,binding,authorize:(action,b)=>allow&&b.sessionId===sid})
    runtime=new SandboxTurnRuntime({bridge,services,model,now:()=>clock})
  }
  const first={message:{sessionId:sid,messageId:'user-1',seq:0,time:clock,
    role:'user',text:'请核对合同'},replyId:'reply-1',replySeq:4}
  try{
    open()
    let result=await runtime.run(first)
    assert.equal(result.state,'completed')
    assert.equal(result.morphPacket,true)
    assert.deepEqual(result.contextKinds,['focus','recall'])
    assert.ok(result.pulseSignals.some(x=>x.signal==='repeated_tool_without_progress'))
    assert.deepEqual(resolved,['events:fixture-one'])
    assert.equal(bridge.history().length,5)
    assert.equal(bridge.history().at(-1).native_message_id,'reply-1')
    bridge.close()
    open()
    result=await runtime.run(first)
    assert.equal(result.state,'already_completed')
    assert.equal(calls,1)
    assert.equal(bridge.history().length,5)
    clock+=5000
    const second={message:{sessionId:sid,messageId:'user-2',seq:5,time:clock,
      role:'user',text:'请继续核对合同'},replyId:'reply-2',replySeq:6}
    allow=false
    await assert.rejects(runtime.run(second),/denied/)
    allow=true;privateContext=true
    result=await runtime.run(second)
    assert.equal(result.state,'output_denied')
    assert.equal(result.reason,'identity_unverified')
    assert.equal(bridge.history().at(-1).native_message_id,'user-2')
    assert.equal(bridge.history().length,6)
    assert.equal(calls,2)
    assert.deepEqual(resolved,['events:fixture-one','events:fixture-one'])
  }finally{bridge?.close();fs.rmSync(root,{recursive:true,force:true})}
})

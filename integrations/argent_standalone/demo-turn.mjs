/** 独立合成回合演示。默认离线；仅 --live 显式允许把虚构输入发送给配置的模型。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {SandboxHostBridge} from './host-bridge.mjs'
import {SandboxTurnRuntime} from './turn-runtime.mjs'
import {createModelAdapter} from './model-adapter.mjs'
const live=process.argv.includes('--live')
if(process.argv.slice(2).some(x=>x!=='--live'))throw Error('仅支持 --live')
if (process.platform === 'win32') {
  console.error('完整回合示例需要 POSIX 目录权限。请在 Linux 或 WSL 运行 npm run demo，或用 npm run demo:action 演练本地改期。')
  process.exit(1)
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'argent-demo-'))
fs.chmodSync(root,0o700)
fs.writeFileSync(path.join(root,'.argent-host-fixture'),'p164-host-fixture-v1\n',{mode:0o600})
const sid=randomUUID(),sha=text=>createHash('sha256').update(text).digest('hex')
const binding={hostId:'public-demo',sessionId:sid}
const gov=Object.fromEntries(Object.entries({persona:'虚构示例助手，依据证据回答。',privacy_fence:'本演示仅使用虚构资料。',interim_directives:'无临时指令。'}).map(([document,text])=>[document,{document,text,sha256:sha(text),path:'fixture/'+document}]))
const memory='虚构温室里有一株兰花。'
const bridge=new SandboxHostBridge({dataRoot:root,binding,authorize:(_action,b)=>b.sessionId===sid&&b.hostId===binding.hostId})
try{
  const services={
    readGovernance:()=>gov,
    room:()=>({sessionId:sid,trusted:true,scene:'private',routeProof:'mapped'}),
    search:()=>({results:[{reference:'events:demo-orchid',kind:'event'}]}),
    authorizeRecall:c=>c.reference==='events:demo-orchid',
    resolve:ref=>({reference:ref,kind:'event',source_verified:true,source_sha256:sha(memory),source_path:'fixture/demo-orchid.json',content:memory}),
    // 该回合只有固定虚构输入，不声明任何真实身份或私人数据访问权。
    authorizeOutput:()=>({allowed:true,reason:'synthetic_fixture_only'})
  }
  const model=live?createModelAdapter({endpoint:process.env.ARGENT_MODEL_ENDPOINT,model:process.env.ARGENT_MODEL_ID,apiKey:process.env.ARGENT_MODEL_API_KEY??''}):{generate:async()=>({text:'离线演示：记忆中的虚构温室有一株兰花。'})}
  const runtime=new SandboxTurnRuntime({bridge,services,model})
  const replyId=randomUUID()
  const result=await runtime.run({message:{sessionId:sid,messageId:randomUUID(),seq:0,time:Date.now(),role:'user',text:'虚构温室里有什么植物？'},replyId,replySeq:1})
  const reply=bridge.history().find(x=>x.native_message_id===replyId)
  console.log(JSON.stringify({mode:live?'live_provider':'offline_fixture',state:result.state,reply:reply?.text,contextKinds:result.contextKinds},null,2))
}finally{bridge.close();fs.rmSync(root,{recursive:true,force:true})}

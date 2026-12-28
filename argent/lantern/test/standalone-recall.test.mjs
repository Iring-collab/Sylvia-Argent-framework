import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const entry=fileURLToPath(new URL('../adapters/standalone/recall-service.mjs',import.meta.url))
function ask(socketPath,query){
  return new Promise((resolve,reject)=>{
    const sock=net.createConnection(socketPath)
    let data=''
    sock.setTimeout(2000,()=>sock.destroy(Error('query timeout')))
    sock.once('connect',()=>sock.write(JSON.stringify({query,limit:10})+'\n'))
    sock.on('data',chunk=>data+=chunk.toString('utf8'))
    sock.once('error',reject)
    sock.once('end',()=>{try{resolve(JSON.parse(data))}catch(e){reject(e)}})
  })
}
async function until(fn,ms=8000){
  const end=Date.now()+ms
  let last
  while(Date.now()<end){
    try{const value=await fn();if(value)return value}catch(e){last=e}
    await delay(80)
  }
  throw last??Error('readiness timeout')
}
async function stop(p){
  if(!p||p.exitCode!==null||p.signalCode!==null)return
  const done=once(p,'exit')
  p.kill('SIGTERM')
  const guard=setTimeout(()=>p.kill('SIGKILL'),3000)
  try{await done}finally{clearTimeout(guard)}
}
test('standalone module layout: real socket, exclusive owner, refresh, restart',{skip:process.platform==='win32'&&'Requires POSIX permissions and Unix sockets. Run under Linux or WSL.',timeout:30000},async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'p164-'))
  const repo=path.join(tmp,'repo'),runtime=path.join(tmp,'runtime')
  const atlas=path.join(repo,'argent/atlas/memory'),core=path.join(repo,'argent/atlas/core')
  fs.mkdirSync(path.join(atlas,'events'),{recursive:true})
  fs.mkdirSync(path.join(atlas,'episodes'),{recursive:true})
  fs.mkdirSync(core,{recursive:true})
  fs.writeFileSync(path.join(core,'authority-layout.json'),JSON.stringify({schema_version:1,layout:'argent'}))
  fs.writeFileSync(path.join(atlas,'events','fixture-event.json'),JSON.stringify({record_id:'fixture-event',status:'active',type:'event',content:'violetfixture event synthetic'}))
  fs.writeFileSync(path.join(atlas,'long_term_memory.md'),'# 2026-11-28\nvioletfixture durable synthetic fact\n')
  fs.writeFileSync(path.join(atlas,'short_term_memory.md'),'# 2026-11-28\nvioletfixture current synthetic state\n')
  fs.writeFileSync(path.join(atlas,'episodes','fixture-episode.md'),'# 2026-11-28\nvioletfixture episode synthetic conversation\n')
  const start=()=>spawn(process.execPath,[entry,'--sandbox','--repo-root',repo,'--runtime-root',runtime,'--refresh-ms','1000'],{stdio:'ignore'})
  let p,other
  const socketPath=path.join(runtime,'recall.sock')
  try{
    p=start()
    const result=await until(async()=>{if(p.exitCode!==null)throw Error('server exited');const r=await ask(socketPath,'violetfixture');return r.hits?.length>=4?r:null})
    assert.deepEqual(new Set(result.hits.map(h=>h.kind)),new Set(['event','long_term','short_term','episode']))
    assert.ok(result.hits.every(h=>!('body' in h)&&!('text' in h)&&!('content' in h)))
    other=start()
    const [code]=await once(other,'exit')
    assert.notEqual(code,0,'concurrent owner must fail')
    assert.ok((await ask(socketPath,'violetfixture')).hits.length>=4)
    fs.writeFileSync(path.join(atlas,'short_term_memory.md'),'# 2026-11-28\nemeraldfixture newer synthetic state\n')
    await until(async()=>{const r=await ask(socketPath,'emeraldfixture');return r.hits?.some(h=>h.kind==='short_term')})
    await stop(p)
    p=start()
    await until(async()=>{const r=await ask(socketPath,'emeraldfixture');return r.hits?.some(h=>h.kind==='short_term')})
    assert.ok(!fs.existsSync(path.join(repo,'memory','events')))
  }finally{await stop(other);await stop(p);fs.rmSync(tmp,{recursive:true,force:true})}
})

test('standalone semantic bridge: real candidate socket, current index hydration, lexical fallback',{skip:process.platform==='win32'&&'Requires POSIX permissions and Unix sockets. Run under Linux or WSL.',timeout:30000},async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'p164-semantic-'))
  const repo=path.join(tmp,'repo'),runtime=path.join(tmp,'runtime')
  const atlas=path.join(repo,'argent/atlas/memory'),core=path.join(repo,'argent/atlas/core')
  fs.mkdirSync(path.join(atlas,'events'),{recursive:true})
  fs.mkdirSync(path.join(atlas,'episodes'),{recursive:true})
  fs.mkdirSync(core,{recursive:true})
  fs.writeFileSync(path.join(core,'authority-layout.json'),JSON.stringify({schema_version:1,layout:'argent'}))
  for(const [id,content] of [['lexical-fixture','lexicalfixture exact search'],['semantic-fixture','unrelated synthetic wording']]){
    fs.writeFileSync(path.join(atlas,'events',id+'.json'),JSON.stringify({
      record_id:id,status:'active',type:'event',content}))
  }
  const artifact=path.join(repo,'semantic.json')
  fs.writeFileSync(artifact,JSON.stringify({records:[{record_ids:['semantic-fixture'],vector:[1,0]}]}))
  fs.mkdirSync(runtime,{mode:0o700})
  fs.writeFileSync(path.join(runtime,'.argent-lantern-sandbox'),'p164-isolated-lantern-v1\n',{mode:0o600})
  const embedding=path.join(runtime,'embed.sock')
  const server=net.createServer(sock=>{
    let data=''
    sock.on('error',()=>{})
    sock.on('data',chunk=>{
      data+=chunk.toString()
      if(data.includes('\n')){
        const request=JSON.parse(data.split('\n')[0])
        assert.equal(request.texts.length,1)
        sock.end(JSON.stringify({vectors:[[1,0]]})+'\n')
      }
    })
  })
  let p
  try{
    server.listen(embedding)
    await once(server,'listening')
    p=spawn(process.execPath,[entry,'--sandbox','--repo-root',repo,'--runtime-root',runtime,
      '--refresh-ms','1000','--semantic-artifact',artifact,'--semantic-socket',embedding],{stdio:'ignore'})
    const socketPath=path.join(runtime,'recall.sock')
    const result=await until(async()=>{
      if(p.exitCode!==null)throw Error('server exited')
      const r=await ask(socketPath,'lexicalfixture')
      return r.hits?.some(h=>h.id==='semantic-fixture'&&h.retrieved_by.includes('semantic'))?r:null
    })
    assert.ok(result.hits.some(h=>h.id==='lexical-fixture'&&h.retrieved_by.includes('bm25')))
    assert.ok(result.hits.every(h=>!('text' in h)&&!('body' in h)&&!('content' in h)))
    await new Promise(resolve=>server.close(resolve))
    const fallback=await ask(socketPath,'lexicalfixture')
    assert.ok(fallback.hits.some(h=>h.id==='lexical-fixture'))
    assert.ok(!fallback.hits.some(h=>h.retrieved_by.includes('semantic')))
  }finally{
    await stop(p)
    if(server.listening)await new Promise(resolve=>server.close(resolve))
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

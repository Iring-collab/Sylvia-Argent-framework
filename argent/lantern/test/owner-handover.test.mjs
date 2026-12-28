import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Writer,dbPath} from '../adapters/node-sqlite/retrieve-sqlite-core.mjs'
import {RetrievalIndex} from '../adapters/node-sqlite/retrieval-index.mjs'

const entry=fileURLToPath(new URL('../adapters/standalone/owner-service.mjs',import.meta.url))
async function until(fn,ms=10000){
  const end=Date.now()+ms
  while(Date.now()<end){try{if(await fn())return}catch{}await delay(100)}
  throw Error('fixture readiness timeout')
}
function ask(socketPath,query){
  return new Promise((resolve,reject)=>{
    let data=''
    const s=net.createConnection(socketPath)
    s.once('connect',()=>s.write(JSON.stringify({query,limit:10})+'\n'))
    s.setTimeout(2000,()=>s.destroy(Error('timeout')))
    s.on('data',x=>data+=x.toString())
    s.once('error',reject)
    s.once('end',()=>{try{resolve(JSON.parse(data))}catch(e){reject(e)}})
  })
}
async function stop(child){
  if(!child||child.exitCode!==null||child.signalCode!==null)return
  const exit=once(child,'exit')
  child.kill('SIGTERM')
  const timer=setTimeout(()=>child.kill('SIGKILL'),5000)
  try{await exit}finally{clearTimeout(timer)}
}
test('existing Host index → independent owner → read-only Host reconnect → rollback',{skip:process.platform==='win32'&&'Requires POSIX permissions and Unix sockets. Run under Linux or WSL.',timeout:40000},async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'p164-owner-'))
  const repoRoot=path.join(tmp,'repo'),dataRoot=path.join(tmp,'runtime')
  const atlas=path.join(repoRoot,'argent/atlas/memory'),core=path.join(repoRoot,'argent/atlas/core')
  fs.mkdirSync(path.join(atlas,'events'),{recursive:true})
  fs.mkdirSync(path.join(atlas,'episodes'),{recursive:true})
  fs.mkdirSync(core,{recursive:true})
  fs.mkdirSync(dataRoot,{mode:0o700})
  fs.writeFileSync(path.join(core,'authority-layout.json'),JSON.stringify({schema_version:1,layout:'argent'}))
  const event=(id,content)=>fs.writeFileSync(path.join(atlas,'events',id+'.json'),JSON.stringify({
    record_id:id,status:'active',type:'event',content}))
  event('original','originalfixture synthetic source')
  const cfg={repoRoot,dataRoot,includeLongTerm:true,includeShortTerm:true,
    searchPersonalCollection:false,personalCollectionPath:'personal_memories',
    recallSkipRefs:[],recallTopK:8}
  const socketPath=path.join(dataRoot,'recall.sock')
  const config=path.join(tmp,'owner.json')
  const existing=dbPath(cfg)
  const values={...cfg,version:1,ownerMode:'standalone',semanticEnabled:false,
    expectedDbPath:existing,socketPath,refreshMs:1000}
  const setConfig=v=>fs.writeFileSync(config,JSON.stringify(v),{mode:0o600})
  let legacy,owner,reader
  const keys=['ARGENT_RECALL_OWNER_MODE','ARGENT_RECALL_INDEX_OWNER','ARGENT_RECALL_SOCKET_OWNER']
  const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]))
  try{
    legacy=new Writer(cfg);legacy.refresh();legacy.close();legacy=null
    assert.ok(fs.existsSync(existing))
    setConfig({...values,expectedDbPath:existing+'.wrong'})
    assert.notEqual(spawnSync(process.execPath,[entry,'--config',config,'--check']).status,0)
    setConfig(values)
    assert.equal(spawnSync(process.execPath,[entry,'--config',config,'--check']).status,0)
    process.env.ARGENT_RECALL_OWNER_MODE='standalone'
    process.env.ARGENT_RECALL_INDEX_OWNER='1'
    process.env.ARGENT_RECALL_SOCKET_OWNER='0'
    assert.throws(()=>new RetrievalIndex(cfg),/conflicts/)
    process.env.ARGENT_RECALL_INDEX_OWNER='0'
    process.env.ARGENT_RECALL_SOCKET_OWNER='1'
    assert.throws(()=>new RetrievalIndex(cfg),/conflicts/)
    process.env.ARGENT_RECALL_SOCKET_OWNER='0'
    owner=spawn(process.execPath,[entry,'--config',config,'--run'],{stdio:'ignore'})
    await until(async()=>{if(owner.exitCode!==null)throw Error('owner exited');return (await ask(socketPath,'originalfixture')).hits?.some(h=>h.id==='original')})
    const duplicate=spawnSync(process.execPath,[entry,'--config',config,'--run'],{skip:process.platform==='win32'&&'Requires POSIX permissions and Unix sockets. Run under Linux or WSL.',timeout:5000})
    assert.notEqual(duplicate.status,0)
    reader=new RetrievalIndex(cfg)
    assert.equal(reader.owner,false)
    assert.equal(reader.writer,null)
    await until(async()=>(await reader.search('originalfixture')).some(h=>h.doc.id==='original'))
    reader.close();reader=null
    // No host reader is alive while the independent service updates the index.
    event('new','newfixture independent source')
    await until(async()=>(await ask(socketPath,'newfixture')).hits?.some(h=>h.id==='new'))
    reader=new RetrievalIndex(cfg)
    await until(async()=>(await reader.search('newfixture')).some(h=>h.doc.id==='new'))
    assert.deepEqual(fs.readdirSync(path.dirname(existing)).filter(x=>x.endsWith('.sqlite')),[path.basename(existing)])
    reader.close();reader=null
    await stop(owner);owner=null
    // Prior writer may resume the same derived DB after standalone owner stops.
    legacy=new Writer(cfg);legacy.refresh();legacy.close();legacy=null
    reader=new RetrievalIndex(cfg)
    await until(async()=>(await reader.search('newfixture')).some(h=>h.doc.id==='new'))
    assert.ok(!fs.existsSync(path.join(repoRoot,'memory/events')))
  }finally{
    reader?.close();legacy?.close();await stop(owner)
    for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k]}
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

/**
 * Production-capable LANTERN owner entrypoint; does not start or stop a host.
 * Same DB and candidate socket ABI as compatible readers. An operator must first
 * disable the incumbent writer/socket owner and verify its process stopped.
 * --check is read-only; --run is explicit and never creates a replacement DB.
 */
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import {parseArgs} from 'node:util'
import {dbPath} from '../node-sqlite/retrieve-sqlite-core.mjs'
import {StandaloneIndex} from '../node-sqlite/standalone-index.mjs'
import {SemanticClient} from '../node-sqlite/semantic-client.mjs'
import {startRecallSocket} from '../node-sqlite/recall-socket.mjs'
import {atlasRoot} from '../../../atlas/adapters/node-fs/authority-paths.mjs'

const fail=s=>{throw Error(s)}
function realFile(p){
  if(typeof p!=='string'||!path.isAbsolute(p)||fs.realpathSync(p)!==p)
    fail('explicit real file required')
  const s=fs.lstatSync(p)
  if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o022))
    fail('unsafe file')
  return s
}
function realDir(p){
  if(typeof p!=='string'||!path.isAbsolute(p)||fs.realpathSync(p)!==p)
    fail('explicit real directory required')
  const s=fs.lstatSync(p)
  if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o022))
    fail('unsafe directory')
  return p
}
function socketPath(p){
  if(typeof p!=='string'||!path.isAbsolute(p)||path.resolve(p)!==p)fail('absolute socket required')
  realDir(path.dirname(p))
  try{
    const s=fs.lstatSync(p)
    if(!s.isSocket()||s.uid!==process.getuid())fail('unsafe socket')
  }catch(e){if(e.code!=='ENOENT')throw e}
  return p
}
// External embedding is a read-only dependency and may be socket-activated
// by a different service user. Do not require ownership of its directory;
// preserve the existing lexical fallback when the artifact/socket is absent.
function externalPath(p,kind){
  if(typeof p!=='string'||!path.isAbsolute(p)||path.resolve(p)!==p)
    fail('absolute semantic endpoint required')
  const parent=path.dirname(p)
  if(fs.realpathSync(parent)!==parent||(fs.statSync(parent).mode&0o022))
    fail('unsafe semantic parent')
  try{
    const s=fs.lstatSync(p)
    if(s.isSymbolicLink()||(kind==='file'?(!s.isFile()||s.nlink!==1||(s.mode&0o022)):!s.isSocket()))
      fail('unsafe semantic endpoint')
  }catch(e){if(e.code!=='ENOENT')throw e}
}
export function readOwnerConfig(file){
  const st=realFile(file)
  if(st.size>65536)fail('owner config too large')
  const c=JSON.parse(fs.readFileSync(file,'utf8'))
  if(c?.version!==1||c.ownerMode!=='standalone')fail('explicit standalone owner config required')
  const cfg={
    repoRoot:realDir(c.repoRoot),dataRoot:realDir(c.dataRoot),
    includeLongTerm:c.includeLongTerm,includeShortTerm:c.includeShortTerm,
    searchPersonalCollection:c.searchPersonalCollection,personalCollectionPath:c.personalCollectionPath,
    recallSkipRefs:c.recallSkipRefs,recallTopK:c.recallTopK,
    semanticEnabled:c.semanticEnabled===true,
  }
  for(const key of ['includeLongTerm','includeShortTerm','searchPersonalCollection','semanticEnabled'])
    if(typeof c[key]!=='boolean')fail('explicit existing index settings required: '+key)
  if(typeof cfg.personalCollectionPath!=='string'||!cfg.personalCollectionPath||
     !Array.isArray(cfg.recallSkipRefs)||!cfg.recallSkipRefs.every(x=>typeof x==='string')||
     !Number.isSafeInteger(cfg.recallTopK)||cfg.recallTopK<1||cfg.recallTopK>200)
    fail('invalid existing index settings')
  atlasRoot(cfg.repoRoot)
  const db=dbPath(cfg)
  if(db!==c.expectedDbPath)fail('existing index identity mismatch')
  realDir(path.dirname(db));realFile(db)
  const interval=c.refreshMs
  if(!Number.isSafeInteger(interval)||interval<1000||interval>3600000)fail('invalid refresh interval')
  const socket=socketPath(c.socketPath)
  if(socket===db)fail('invalid socket identity')
  if(cfg.semanticEnabled){
    externalPath(c.semanticArtifactPath,'file');externalPath(c.semanticSocketPath,'socket')
    if(c.semanticSocketPath===socket||!Number.isSafeInteger(c.semanticTimeoutMs)||
       c.semanticTimeoutMs<100||c.semanticTimeoutMs>5000||
       !Number.isFinite(c.semanticThreshold)||c.semanticThreshold<0||c.semanticThreshold>1)
      fail('invalid semantic settings')
  }
  return {cfg,db,socket,interval,semantic:cfg.semanticEnabled?{
    socketPath:c.semanticSocketPath,artifactPath:c.semanticArtifactPath,
    timeoutMs:c.semanticTimeoutMs,threshold:c.semanticThreshold
  }:null}
}
async function incumbent(socket){
  return new Promise(resolve=>{
    const s=net.createConnection(socket)
    let done=false
    const end=v=>{if(done)return;done=true;s.destroy();resolve(v)}
    s.once('connect',()=>end(true))
    s.once('error',e=>end(!['ENOENT','ECONNREFUSED'].includes(e.code)))
    s.setTimeout(1000,()=>end(true))
  })
}
async function run(config){
  const {cfg,db,socket,interval,semantic:settings}=config
  // Protect independently launched owners. Legacy owners lack this lock, so
  // deployment must stop the incumbent and disable any host-owned index and socket writers.
  const lock=db+'.argent-owner'
  fs.mkdirSync(lock,{mode:0o700})
  process.once('exit',()=>{try{fs.rmdirSync(lock)}catch{}})
  let index,semantic,server,timer,closed=false
  function close(){
    if(closed)return
    closed=true;clearInterval(timer)
    try{server?.close()}finally{try{semantic?.close()}finally{index?.close()}}
  }
  process.once('SIGTERM',close);process.once('SIGINT',close)
  try{
    if(await incumbent(socket))fail('incumbent recall socket active or unknown')
    if(closed)return
    index=new StandaloneIndex(cfg)
    await index.refresh()
    if(closed)return
    if(settings){semantic=new SemanticClient(settings);semantic._load()}
    server=startRecallSocket(index,{socketPath:socket,semantic})
    const until=Date.now()+5000
    while(!closed&&Date.now()<until&&server.status().state!=='ready')
      await new Promise(r=>setTimeout(r,50))
    if(closed)return
    if(server.status().state!=='ready')fail('recall socket not ready')
    console.log(JSON.stringify({state:'ready',owner:'argent-lantern',pid:process.pid}))
    timer=setInterval(()=>void index.refresh().catch(()=>console.error('LANTERN refresh unavailable')),interval)
  }catch(e){close();throw e}
}
const {values}=parseArgs({options:{config:{type:'string'},check:{type:'boolean'},run:{type:'boolean'}}})
if(!values.config||Boolean(values.check)===Boolean(values.run))
  fail('choose exactly one of --check or --run with --config')
const config=readOwnerConfig(values.config)
if(values.check)console.log(JSON.stringify({state:'checked',db:config.db,socket:config.socket,semantic:Boolean(config.semantic)}))
else await run(config)

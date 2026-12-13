/**
 * P1-64 isolated standalone LANTERN lifecycle prototype.
 * Reuses the exact deployed-index algorithm and read-only socket contract.
 * Does not launch Host, change authoritative sources, or take its production socket.
 * Runtime code is under LANTERN; host mirror is not imported.
 */
import fs from 'node:fs'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {StandaloneIndex} from '../node-sqlite/standalone-index.mjs'
import {startRecallSocket} from '../node-sqlite/recall-socket.mjs'
import {SemanticClient} from '../node-sqlite/semantic-client.mjs'

const {values} = parseArgs({options:{
  'repo-root':{type:'string'}, 'runtime-root':{type:'string'},
  'refresh-ms':{type:'string',default:'60000'}, 'semantic-artifact':{type:'string'},
  'semantic-socket':{type:'string'}, sandbox:{type:'boolean',default:false}
}})
if (!values.sandbox || !values['repo-root'] || !values['runtime-root'])
  throw Error('explicit --sandbox --repo-root --runtime-root required')
const interval = Number(values['refresh-ms'])
if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 3600000)
  throw Error('invalid refresh interval')
if (!path.isAbsolute(values['repo-root']) || !path.isAbsolute(values['runtime-root']))
  throw Error('absolute roots required')
const repoRoot=fs.realpathSync(values['repo-root'])
const requested=path.resolve(values['runtime-root'])
const contains=(a,b)=>a===b||b.startsWith(a+path.sep)
if(contains(repoRoot,requested)||contains(requested,repoRoot))throw Error('separate runtime root required')
fs.mkdirSync(requested,{recursive:true,mode:0o700})
const dataRoot=fs.realpathSync(requested)
if(dataRoot!==requested||contains(repoRoot,dataRoot)||contains(dataRoot,repoRoot))
  throw Error('unsafe runtime root')
const stat=fs.statSync(dataRoot)
if(!stat.isDirectory()||(stat.mode&0o077)!==0)throw Error('runtime root must be private')
const marker=path.join(dataRoot,'.argent-lantern-sandbox')
if(!fs.existsSync(marker)){
  if(fs.readdirSync(dataRoot).length)throw Error('refuse unmarked nonempty runtime root')
  fs.writeFileSync(marker,'p164-isolated-lantern-v1\n',{mode:0o600,flag:'wx'})
}else if(fs.lstatSync(marker).isSymbolicLink()||
         fs.readFileSync(marker,'utf8')!=='p164-isolated-lantern-v1\n')
  throw Error('invalid sandbox marker')
// Optional semantic bridge reuses the existing artifact and embedding protocol.
// In sandbox mode it must NEVER reach the real production embedding socket.
const artifact=values['semantic-artifact'],embeddingSocket=values['semantic-socket']
if(Boolean(artifact)!==Boolean(embeddingSocket))throw Error('semantic artifact and socket must be paired')
function within(root,file,required){
  if(!path.isAbsolute(file)||path.resolve(file)!==file||!contains(root,file)||root===file)
    throw Error('semantic path outside fixture')
  if(fs.realpathSync(path.dirname(file))!==path.dirname(file))throw Error('unsafe semantic parent')
  if(required||fs.existsSync(file)){
    const st=fs.lstatSync(file)
    if(st.isSymbolicLink()||fs.realpathSync(file)!==file||
       (required?!st.isFile():!st.isSocket()))throw Error('unsafe semantic endpoint')
  }
}
if(artifact){within(repoRoot,artifact,true);within(dataRoot,embeddingSocket,false)}
const lock=path.join(dataRoot,'.owner')
fs.mkdirSync(lock,{mode:0o700}) // deliberately refuse residual lock; verify owner before manual recovery
const unlock=()=>{try{fs.rmdirSync(lock)}catch{}}
process.once('exit',unlock)
const cfg={repoRoot,dataRoot,includeLongTerm:true,includeShortTerm:true,
  searchPersonalCollection:false,recallSkipRefs:[],recallTopK:8,semanticEnabled:Boolean(artifact)}
let index,socket,timer,semantic
let stopped=false
function close(){
  if(stopped)return
  stopped=true
  clearInterval(timer)
  try{socket?.close()}finally{try{semantic?.close()}finally{index?.close()}}
}
try{
  index=new StandaloneIndex(cfg)
  await index.refresh()
  if(artifact){
    semantic=new SemanticClient({socketPath:embeddingSocket,artifactPath:artifact,timeoutMs:1000,threshold:0.55,log:()=>{}})
    semantic._load()
  }
  socket=startRecallSocket(index,{socketPath:path.join(dataRoot,'recall.sock'),semantic,
    log:()=>{}}) // no source content or query in diagnostics
  timer=setInterval(()=>{
    void index.refresh().catch(()=>console.error('LANTERN refresh failed; index unavailable'))
  },interval)
  const shutdown=()=>{try{close()}catch{process.exitCode=1}}
  process.once('SIGTERM',shutdown)
  process.once('SIGINT',shutdown)
}catch(error){
  close()
  throw error
}

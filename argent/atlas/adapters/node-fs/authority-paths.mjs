import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'

export const LEGACY='memory'
export const MODULE='argent/atlas/memory'
export const MARKER='argent/atlas/core/authority-layout.json'
const collections=new Set(['events','episodes','event_variants'])
const files=new Set(['working_state.md','working_content.md','working_history.md','working_view_manifest.json','working_view_intake.jsonl','working_view_drafts.jsonl','supersession_adjudications.json','change_log.md'])
const managed=name=>collections.has(name)||files.has(name)||/^(?:long_term|short_term)(?:_[a-z0-9_-]+)?\.md$/.test(name)
export function logicalPath(relative){
  if(typeof relative!=='string')return null
  const value=relative.replaceAll('\\','/')
  const prefix=[MODULE+'/',LEGACY+'/'].find(p=>value.startsWith(p))
  if(!prefix)return null
  const parts=value.slice(prefix.length).split('/')
  if(parts.some(p=>!p||p==='.'||p==='..')||!managed(parts[0])||(parts.length>1&&!collections.has(parts[0])))return null
  return LEGACY+'/'+parts.join('/')
}
export function relativeFor(layout,relative){
  const logical=logicalPath(relative)
  if(!logical)return relative
  if(layout!==LEGACY&&layout!==MODULE)throw Error('unknown_authority_layout')
  return layout+logical.slice(LEGACY.length)
}
function safe(root,relative){
  let item=root
  for(const part of relative.split('/')){
    item=path.join(item,part)
    try{if(fs.lstatSync(item).isSymbolicLink())throw Error('authority_symlink')}
    catch(e){if(e.code!=='ENOENT')throw e}
  }
  return item
}
function markerLayout(raw){
  if(raw===null)return LEGACY
  const v=JSON.parse(raw)
  if(!v||Object.keys(v).length!==2||v.schema_version!==1||v.layout!=='argent')throw Error('authority_marker_invalid')
  return MODULE
}
export function atlasLayout(root){
  const marker=safe(root,MARKER)
  let raw=null
  try{
    const s=fs.lstatSync(marker)
    if(!s.isFile()||s.size>4096)throw Error('authority_marker_invalid')
    raw=fs.readFileSync(marker,'utf8')
  }catch(e){if(e.code!=='ENOENT')throw e}
  const layout=markerLayout(raw),other=safe(root,layout===LEGACY?MODULE:LEGACY)
  let names=[]
  try{names=fs.readdirSync(other)}catch(e){if(e.code!=='ENOENT')throw e}
  if(names.some(managed))throw Error('authority_layout_split')
  return layout
}
export function atlasRoot(root){return safe(root,atlasLayout(root))}
export function atlasRelative(root,relative){
  if(!logicalPath(relative))return relative
  const result=relativeFor(atlasLayout(root),relative)
  safe(root,result)
  return result
}
export function atlasPath(root,relative){
  if(!logicalPath(relative))return path.resolve(root,relative)
  return safe(root,atlasRelative(root,relative))
}
function git(root,args,env={}){
  return execFileSync('git',['-C',root,...args],{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024,env:{...process.env,...env,GIT_TERMINAL_PROMPT:'0'}})
}
export function gitAtlasLayout(root,ref,env={}){
  const commit=git(root,['rev-parse','--verify',ref+'^{commit}'],env).trim()
  if(!/^[a-f0-9]{40,64}$/.test(commit))throw Error('authority_git_commit_invalid')
  const marker=git(root,['ls-tree','-z',commit,'--',MARKER],env)
  let raw=null
  if(marker){
    if(!marker.startsWith('100644 blob '))throw Error('authority_marker_invalid')
    raw=git(root,['show',commit+':'+MARKER],env)
    if(Buffer.byteLength(raw)>4096)throw Error('authority_marker_invalid')
  }
  const layout=markerLayout(raw),other=layout===LEGACY?MODULE:LEGACY
  if(git(root,['ls-tree','-z',commit,'--',other],env)){
    const entries=git(root,['ls-tree','-z',commit+':'+other],env).split('\0').filter(Boolean)
    if(entries.some(row=>managed(row.slice(row.indexOf('\t')+1))))throw Error('authority_git_layout_split')
  }
  return layout
}
export function gitAtlasRelative(root,ref,relative,env={}){return relativeFor(gitAtlasLayout(root,ref,env),relative)}

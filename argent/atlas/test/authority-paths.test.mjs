import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {atlasLayout, atlasPath, logicalPath, relativeFor, gitAtlasLayout, MARKER, MODULE, LEGACY} from '../adapters/node-fs/authority-paths.mjs'

const temp=t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-layout-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root}
const write=(root,rel,body)=>{const f=path.join(root,rel);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,body);return f}
const mark=root=>write(root,MARKER,'{"schema_version":1,"layout":"argent"}')
test('explicit layout, stable logical aliases, protected directories unchanged',t=>{
  const root=temp(t)
  assert.equal(atlasLayout(root),LEGACY)
  assert.equal(atlasPath(root,'memory/events/e.json'),path.join(root,'memory/events/e.json'))
  mark(root)
  assert.equal(atlasLayout(root),MODULE)
  assert.equal(atlasPath(root,'memory/events/e.json'),path.join(root,MODULE,'events/e.json'))
  assert.equal(logicalPath(MODULE+'/events/e.json'),'memory/events/e.json')
  assert.equal(relativeFor(MODULE,'memory/archive/x'),'memory/archive/x')
  assert.equal(logicalPath('memory/events/../identity/x'),null)
})
test('reject alternate source root, including a different event',t=>{
  const root=temp(t)
  mark(root)
  write(root,'memory/events/other.json','{}')
  assert.throws(()=>atlasPath(root,'memory/events/new.json'),/authority_layout_split/)
})
test('Git snapshot selects the layout and refuses a mixed tree',t=>{
  const root=temp(t)
  const git=(...a)=>execFileSync('git',['-C',root,...a],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
  git('init','-q');git('config','user.name','Synthetic');git('config','user.email','synthetic@example.invalid')
  write(root,'memory/events/e.json','{}');git('add','.');git('commit','-qm','legacy')
  assert.equal(gitAtlasLayout(root,'HEAD'),LEGACY)
  fs.mkdirSync(path.join(root,MODULE,'events'),{recursive:true})
  git('mv','memory/events/e.json',MODULE+'/events/e.json');mark(root)
  git('add','.');git('commit','-qm','move')
  assert.equal(gitAtlasLayout(root,'HEAD'),MODULE)
  write(root,'memory/events/new.json','{}');git('add','.');git('commit','-qm','split')
  assert.throws(()=>gitAtlasLayout(root,'HEAD'),/authority_git_layout_split/)
})

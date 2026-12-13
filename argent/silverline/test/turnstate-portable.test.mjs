import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {appendLastHuman,readLastHumanChain,latestLastHuman,alreadySeen,createTurnPhases,inferPhaseFromLines,migrateLegacyState} from '../adapters/node-fs/turnstate.js'
test('独立回合追加、去重和状态推断（虚构数据）',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'argent-turn-'))
  try{
    const m={sessionId:'example-room',messageId:'a',at:1760000000000}
    assert.equal(appendLastHuman(root,m),true)
    assert.equal(alreadySeen(readLastHumanChain(root),'example-room','a'),true)
    assert.equal(latestLastHuman(root).messageId,'a')
    assert.equal(inferPhaseFromLines(['{"type":"turn/start"}','{"type":"turn/end"}']),'idle')
    const phases=createTurnPhases()
    phases.start('example-room',1)
    assert.equal(phases.of('example-room').phase,'running')
    phases.end('example-room',1)
    assert.equal(phases.of('example-room').phase,'idle')
    assert.equal(migrateLegacyState(root),null)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {SandboxHostBridge} from './host-bridge.mjs'

test('native session capture, idempotence, source identity and restart with existing ATLAS writer',{skip:process.platform==='win32'&&'Requires POSIX directory ownership and modes. Run under Linux or WSL.'},()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'argent-host-'))
  fs.writeFileSync(path.join(root,'.argent-host-fixture'),'p164-host-fixture-v1\n',{mode:0o600})
  let allowed=true,bridge
  const binding={hostId:'synthetic-host',sessionId:'12345678-1234-1234-1234-123456789abc'}
  const open=()=>new SandboxHostBridge({dataRoot:root,binding,
    authorize:(action,b)=>allowed&&b.sessionId===binding.sessionId})
  const row={sessionId:binding.sessionId,messageId:'msg-1',seq:0,time:1795860000000,role:'user',text:'synthetic test input'}
  try{
    bridge=open()
    assert.equal(bridge.capture(row).state,'written')
    assert.equal(bridge.capture(row).state,'duplicate')
    assert.throws(()=>bridge.capture({...row,sessionId:'other'}),/invalid native message/)
    allowed=false
    assert.throws(()=>bridge.capture({...row,seq:1}),/denied/)
    assert.throws(()=>bridge.history(),/denied/)
    allowed=true
    bridge.close();bridge=open()
    assert.equal(bridge.history().length,1)
    assert.equal(bridge.history()[0].native_message_id,'msg-1')
    assert.equal(bridge.history()[0].source_host,'synthetic-host')
    assert.equal(bridge.capture(row).state,'duplicate')
    assert.throws(()=>bridge.capture({...row,messageId:'msg-conflict'}),/capture refused/)
    assert.equal(bridge.capture({...row,messageId:'msg-2',seq:1,role:'assistant',text:'synthetic response'}).state,'written')
    assert.equal(bridge.history().length,2)
  }finally{bridge?.close();fs.rmSync(root,{recursive:true,force:true})}
})

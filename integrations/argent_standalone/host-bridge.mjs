/**
 * Non-Host host seam for P1-64. Uses the existing ATLAS B4 writer; no new raw
 * journal format, storage authority or grant. Only a trusted adapter may bind
 * a native session and supply messages. This is local code, not an RPC route.
 */
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {RawSessionWriter as CooperativeRawWriter,normalizeRawRecord} from '../../argent/atlas/adapters/node-fs/raw-store.mjs'

const safeId=s=>typeof s==='string'&&/^[A-Za-z0-9._:-]{1,180}$/.test(s)
const sha=s=>createHash('sha256').update(s,'utf8').digest('hex')
const roles={user:'human',assistant:'model',tool:'tool'}
export class SandboxHostBridge {
  constructor({dataRoot,authorize,binding}){
    if(typeof authorize!=='function'||!binding||!safeId(binding.hostId)||!safeId(binding.sessionId))
      throw Error('trusted host binding required')
    if(!path.isAbsolute(dataRoot)||fs.realpathSync(dataRoot)!==path.resolve(dataRoot))
      throw Error('explicit private fixture root required')
    const marker=path.join(dataRoot,'.argent-host-fixture')
    if(fs.lstatSync(marker).isSymbolicLink()||fs.readFileSync(marker,'utf8')!=='p164-host-fixture-v1\n'
       ||(fs.statSync(dataRoot).mode&0o077)!==0)
      throw Error('sandbox only')
    this.binding=Object.freeze({...binding})
    this.authorize=authorize
    this.writer=new CooperativeRawWriter({rawDir:path.join(dataRoot,'raw'),writerId:'p164-fixture-host'})
    this.closed=false
  }
  check(action){
    if(this.closed||this.authorize(action,this.binding)!==true)throw Error('host binding denied')
  }
  capture(message){
    this.check('capture')
    if(!message||message.sessionId!==this.binding.sessionId||
       !safeId(message.messageId)||!Object.hasOwn(roles,message.role)||
       !Number.isSafeInteger(message.seq)||message.seq<0||
       !Number.isSafeInteger(message.time)||message.time<0||
       typeof message.text!=='string'||Buffer.byteLength(message.text)>262144)
      throw Error('invalid native message')
    // Stable source hash binds original native id, sequence and text. The
    // fixture has no native packet bytes outside this representation.
    const hash=sha(JSON.stringify([this.binding.hostId,message.sessionId,
      message.messageId,message.seq,message.time,message.role,message.text]))
    const row=normalizeRawRecord({sessionId:message.sessionId,seq:message.seq,
      time:message.time,role:message.role,origin:roles[message.role],text:message.text,
      rawSha256:hash})
    // Existing B4 accepts additional provenance fields; hash includes both
    // so altered native identity cannot be treated as an identical duplicate.
    row.source_host=this.binding.hostId
    row.native_message_id=message.messageId
    this.check('capture')
    const r=this.writer.append(row)
    if(!r.written&&!r.duplicate)throw Error('raw capture refused: '+r.reason)
    return {state:r.written?'written':'duplicate',seq:message.seq,source_sha256:hash}
  }
  history(){
    this.check('read_session')
    const r=this.writer.read(this.binding.sessionId,{strictConflicts:true})
    if(r.contested||r.issues?.length)throw Error('session history not verified')
    this.check('read_session')
    return r.records
  }
  close(){if(!this.closed){this.closed=true;this.writer.close()}}
}

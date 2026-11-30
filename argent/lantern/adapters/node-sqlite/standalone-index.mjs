import {BoundedRPC} from './bounded-rpc.mjs'

/** One index owner; reads and refresh run off the socket event loop.
 *  Failures are explicit, never converted to a verified empty query.
 */
export class StandaloneIndex {
  constructor(cfg){
    const url=new URL('./retrieve-worker.mjs',import.meta.url)
    const rpc=writer=>new BoundedRPC(url,{execArgv:[],workerData:{cfg,writer},
      resourceLimits:{maxOldGenerationSizeMb:writer?384:192}},{maxQueued:writer?1:6})
    this.writer=rpc(true);this.reader=rpc(false)
    this.ready=false;this.closed=false;this.pending=null
    this.semanticEnabled=cfg.semanticEnabled===true;this.docs=[];this.revision=null
  }
  refresh(){
    if(this.closed)return Promise.reject(Error('recall index closed'))
    if(this.pending)return this.pending
    this.pending=(async()=>{
      try{
        await this.writer.call('refresh',[],120000)
        const snapshot=await this.reader.call(this.semanticEnabled?'snapshot':'state',
          this.semanticEnabled?[this.revision]:[],10000)
        const {health,generation}=snapshot
        if(this.closed||!generation||health?.state!=='ready')throw Error('recall index unavailable')
        if(this.semanticEnabled){
          if(snapshot.docs)this.docs=snapshot.docs
          this.revision=generation.indexRevision
        }
        this.ready=true
      }catch(e){this.ready=false;throw e}
      finally{this.pending=null}
    })()
    return this.pending
  }
  async search(query,options={}){
    if(!this.ready||this.closed)throw Error('recall index unavailable')
    return this.reader.call('search',[query,{...options,includeText:false}],4000)
  }
  effectiveStatus(doc){return doc.effectiveStatus??doc.status}
  async hydrateHits(hits){
    if(!this.ready||!this.semanticEnabled||this.closed||!this.revision)return []
    const revision=this.revision
    const requested=new Map(hits.map(h=>[h.doc.pk,JSON.stringify([h.doc.ref,h.doc.id])]))
    const rows=await this.reader.call('hydrate',[[...requested.keys()],revision,false],4000)
    if(revision!==this.revision||!this.ready)return []
    const matched=new Map(rows.filter(d=>requested.get(d.pk)===JSON.stringify([d.ref,d.id])).map(d=>[d.pk,d]))
    return hits.flatMap(h=>matched.has(h.doc.pk)?[{...h,doc:matched.get(h.doc.pk)}]:[])
  }
  close(){
    if(this.closed)return
    this.closed=true;this.ready=false
    this.reader.close();this.writer.close()
  }
}

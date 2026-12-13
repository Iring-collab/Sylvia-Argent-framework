import {installStats,refreshHidden,rankPage} from './retrieve-fast.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { atlasRoot, atlasPath, atlasRelative, logicalPath } from '../../../atlas/adapters/node-fs/authority-paths.mjs'
import {createHash,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {termFreq,resolveFrom} from './index-util.mjs'
import {sourceLinks,sourceRanges,sourceSessions,sourceWindows,sourceAnchors} from './recall-quality.mjs'
const sha=x=>createHash('sha256').update(x).digest('hex')
const fp=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':')
const order=(a,b)=>a<b?-1:a>b?1:0
const version='sqlite-recall/v4'
export function dbPath(c){
  const key=JSON.stringify([path.resolve(c.repoRoot),!!c.includeLongTerm,!!c.includeShortTerm,!!c.searchPersonalCollection,c.personalCollectionPath??'iring_memories',[...(c.recallSkipRefs??[])].sort()])
  return path.join(c.dataRoot??path.join(c.repoRoot,'.runtime'),'recall-index',sha(version+key)+'.sqlite')
}
function files(c){
  const out=[]
  const add=(dir,re,kind,optional=false,logical=null)=>{
    let names
    try{names=fs.readdirSync(dir).sort()}catch(e){if(optional&&e.code==='ENOENT')return;throw e}
    for(const n of names)if(re.test(n)){
      const file=path.join(dir,n), s=fs.statSync(file)
      if(!s.isFile())throw Error('not regular file: '+file)
      out.push({file,ref:path.relative(c.repoRoot,file).split(path.sep).join('/'),logical:logical?logical+'/'+n:null,kind,fp:fp(s)})
    }
  }
  const m=atlasRoot(c.repoRoot)
  add(path.join(m,'events'),/\.json$/,'event')
  if(c.includeLongTerm)add(m,/^long_term[^/]*\.md$/i,'long_term')
  if(c.includeShortTerm)add(m,/^short_term[^/]*\.md$/i,'short_term')
  add(path.join(m,'episodes'),/\.(md|json)$/,'episode')
  add(path.join(c.repoRoot,'memory',"agent's call"),/\.(md|json)$/,'episode',true)
  if(c.searchPersonalCollection)add(resolveFrom(c.repoRoot,c.personalCollectionPath??'iring_memories'),/\.(md|json)$/,'personal',false,'iring_memories')
  return out
}
function parse(raw,f,c){
  const ref=f.logical??f.ref, docs=[]
  if(f.kind==='event'){
    let o=JSON.parse(raw), name=path.basename(f.file,'.json')
    if(o&&typeof o.summary==='string'&&o.summary.trim()&&!o.content&&!Object.hasOwn(o,'status')&&(o.record_id??o.id)===name)o={...o,content:o.summary,status:'active'}
    if(!o||typeof o.content!=='string')throw Error('invalid event '+f.ref)
    docs.push({id:String(o.record_id??o.id??name),kind:'event',type:o.type??'unknown',status:o.status??'active',supersedes:Array.isArray(o.supersedes)?o.supersedes.filter(x=>typeof x==='string'&&x.trim()):[],date:o.occurred_at??o.recorded_at??'',ref,text:o.content,sourceLinks:sourceLinks(o.source),sourceRanges:sourceRanges(o.source),sourceSessions:sourceSessions(o.source),sourceWindows:sourceWindows(o.source)})
  }else{
    let heading='',buffer=[],index=0
    const flush=()=>{const text=buffer.join('\n').trim();buffer=[];if(text.length<12)return;docs.push({id:ref+'#'+index++,kind:f.kind,type:f.kind,status:'active',date:(/(\d{4}-\d{2}-\d{2})/.exec(heading)??/(\d{4}-\d{2}-\d{2})/.exec(text)??[])[1]??'',ref,heading,text:text.slice(0,4000)})}
    for(const line of raw.split('\n')){if(/^#{1,6}\s/.test(line)){flush();heading=line.replace(/^#{1,6}\s*/,'').trim()}else if(!line.trim())flush();else buffer.push(line)}flush()
  }
  for(const d of docs)if((c.recallSkipRefs??[]).some(r=>(logicalPath(r)??r)===(logicalPath(d.ref)??d.ref)))d.inject=false
  return docs
}
// Completeness is narrower than a positive source link. A direct extractor
// record names exactly one original message; anything else remains opaque.
// Never derive a negative claim from an incomplete legacy or digest source.
function completeSourceLinks(raw,kind,docs){
  if(kind!=='event'||docs.length!==1)return 0
  const o=JSON.parse(raw),a=o.source
  if(!Array.isArray(a)||a.length!==4||!a.every(x=>typeof x==='string'))return 0
  const links=docs[0].sourceLinks
  return Number(links?.length===1&&!!links[0].messageId&&
    /^Host 会话 /.test(a[0])&&/^用户原话逐字引用：「[\s\S]*」$/.test(a[1])&&
    /^原文 sha256 [a-f0-9]{64}$/.test(a[2])&&/^原始消息 ID [A-Za-z0-9._:-]{1,180}$/.test(a[3]))
}
function voids(c){try{return [...new Set((JSON.parse(fs.readFileSync(atlasPath(c.repoRoot,'memory/supersession_adjudications.json'),'utf8')).void_supersessions??[]).filter(e=>typeof e?.from==='string'&&typeof e?.to==='string').map(e=>JSON.stringify([e.from,e.to])))].sort()}catch(e){if(e.code==='ENOENT')return [];throw e}}
const schema=[
'CREATE TABLE IF NOT EXISTS sources(ref TEXT PRIMARY KEY,file TEXT NOT NULL,fp TEXT NOT NULL,digest TEXT NOT NULL,projection TEXT NOT NULL,ord INTEGER NOT NULL)',
"CREATE TABLE IF NOT EXISTS docs(pk INTEGER PRIMARY KEY,source TEXT NOT NULL REFERENCES sources(ref) ON DELETE CASCADE,idx INTEGER NOT NULL,meta TEXT NOT NULL,body TEXT NOT NULL,len INTEGER NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,kind TEXT NOT NULL,date_jd REAL GENERATED ALWAYS AS (CASE WHEN substr(json_extract(meta,'$.date'),1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN julianday(substr(json_extract(meta,'$.date'),1,10)) ELSE NULL END) STORED)",
'CREATE INDEX IF NOT EXISTS docs_source ON docs(source)',
'CREATE INDEX IF NOT EXISTS docs_id ON docs(id)',
'CREATE TABLE IF NOT EXISTS postings(term TEXT NOT NULL,pk INTEGER NOT NULL REFERENCES docs(pk) ON DELETE CASCADE,tf INTEGER NOT NULL,PRIMARY KEY(term,pk)) WITHOUT ROWID',
'CREATE INDEX IF NOT EXISTS postings_pk ON postings(pk)',
'CREATE TABLE IF NOT EXISTS df(term TEXT PRIMARY KEY,n INTEGER NOT NULL) WITHOUT ROWID',
'CREATE TABLE IF NOT EXISTS edges(pk INTEGER NOT NULL REFERENCES docs(pk) ON DELETE CASCADE,target TEXT NOT NULL,PRIMARY KEY(pk,target)) WITHOUT ROWID',
'CREATE INDEX IF NOT EXISTS edges_target ON edges(target)',
'CREATE TABLE IF NOT EXISTS message_links(sid TEXT NOT NULL,seq INTEGER NOT NULL,rawsha TEXT NOT NULL,message_id TEXT NOT NULL,pk INTEGER NOT NULL REFERENCES docs(pk) ON DELETE CASCADE,PRIMARY KEY(sid,seq,rawsha,pk)) WITHOUT ROWID',
'CREATE INDEX IF NOT EXISTS message_links_id ON message_links(sid,message_id,rawsha)',
'CREATE TABLE IF NOT EXISTS message_ranges(sid TEXT NOT NULL,seq_start INTEGER NOT NULL,seq_end INTEGER NOT NULL,pk INTEGER NOT NULL REFERENCES docs(pk) ON DELETE CASCADE,PRIMARY KEY(sid,seq_start,seq_end,pk)) WITHOUT ROWID',
'CREATE INDEX IF NOT EXISTS message_ranges_span ON message_ranges(sid,seq_start,seq_end)',
'CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)'
].join(';')
function open(c,writer){const file=dbPath(c);if(writer)fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});const db=new DatabaseSync(file,{readOnly:!writer});db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA cache_size=-8192;');if(writer){fs.chmodSync(file,0o600);db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;'+schema);installStats(db);installLineage(db)}return db}
const get=(db,k,def=null)=>{const x=db.prepare('SELECT value FROM meta WHERE key=?').get(k);return x?JSON.parse(x.value):def}
const put=(db,k,v)=>db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,JSON.stringify(v))
// Additive migration inside the existing derived database; no corpus rebuild.
// Older rows are known only as of their actual committed generation, and their
// negative source lineage is opaque until a new verified read supplies it.
function installLineage(db){
  db.exec('BEGIN IMMEDIATE')
  try{
    // Keep the existing sources schema intact so the previous writer still
    // works after rollback. This is derived metadata in the same SQLite DB.
    db.exec('CREATE TABLE IF NOT EXISTS source_lineage(ref TEXT PRIMARY KEY REFERENCES sources(ref) ON DELETE CASCADE,observed_ms INTEGER NOT NULL,complete_links INTEGER NOT NULL CHECK(complete_links IN (0,1))) WITHOUT ROWID')
    const g=get(db,'generation')
    if(Number.isSafeInteger(g?.activatedAtMs)&&g.activatedAtMs>0)db.prepare('INSERT OR IGNORE INTO source_lineage SELECT ref,?,0 FROM sources').run(g.activatedAtMs)
    db.exec('CREATE INDEX IF NOT EXISTS source_lineage_opaque_epoch ON source_lineage(observed_ms) WHERE complete_links=0')
    db.exec('CREATE INDEX IF NOT EXISTS message_links_hash ON message_links(sid,rawsha)')
    // Triggers keep negative claims disabled if an older writer adds sources
    // after rollback; its source insert remains fully compatible.
    db.exec("CREATE TRIGGER IF NOT EXISTS source_lineage_invalidate AFTER INSERT ON sources BEGIN INSERT INTO meta VALUES('lineage_complete','false') ON CONFLICT(key) DO UPDATE SET value='false'; END")
    put(db,'lineage_complete',!db.prepare('SELECT 1 FROM sources s LEFT JOIN source_lineage l ON l.ref=s.ref WHERE l.ref IS NULL LIMIT 1').get())
    db.exec('COMMIT')
  }catch(e){db.exec('ROLLBACK');throw e}
}
export class Writer{
  constructor(c){this.c=c;this.db=open(c,true)}
  refresh(){
    const {db,c}=this;let stats={changed:0,removed:0,unchanged:0}, began=false
    try{
      const all=files(c), vs=voids(c), old=new Map(db.prepare('SELECT s.*,l.observed_ms,l.complete_links FROM sources s LEFT JOIN source_lineage l ON l.ref=s.ref').all().map(x=>[x.ref,x]))
      const refs=new Set(all.map(f=>f.ref)), changed=all.filter(f=>old.get(f.ref)?.fp!==f.fp)
      const removed=[...old.keys()].filter(k=>!refs.has(k))
      const reorder=all.some((f,i)=>old.get(f.ref)?.ord!==i)
      const prev=get(db,'generation'), same=JSON.stringify(vs)===JSON.stringify(get(db,'voids',[]))
      if(prev&&!changed.length&&!removed.length&&!reorder&&same){put(db,'health',{state:'ready',checkedAt:Date.now(),changed:0,removed:0,unchanged:all.length});return}
      db.exec('BEGIN IMMEDIATE');began=true
      const erase=ref=>{
        for(const x of db.prepare('SELECT p.term,COUNT(*) AS n FROM postings p JOIN docs d ON d.pk=p.pk WHERE d.source=? GROUP BY p.term').all(ref))db.prepare('UPDATE df SET n=n-? WHERE term=?').run(x.n,x.term)
        db.prepare('DELETE FROM sources WHERE ref=?').run(ref)
      }
      for(const ref of removed){erase(ref);stats.removed++}
      const changedSet=new Set(changed.map(f=>f.ref))
      const insertPosting=db.prepare('INSERT INTO postings VALUES(?,?,?)'), bumpDf=db.prepare('INSERT INTO df VALUES(?,1) ON CONFLICT(term) DO UPDATE SET n=n+1')
      const putLineage=db.prepare('INSERT INTO source_lineage VALUES(?,?,?) ON CONFLICT(ref) DO UPDATE SET observed_ms=excluded.observed_ms,complete_links=excluded.complete_links')
      for(let i=0;i<all.length;i++){
        const f=all[i]
        if(!changedSet.has(f.ref)){db.prepare('UPDATE sources SET ord=? WHERE ref=? AND ord<>?').run(i,f.ref,i);stats.unchanged++;continue}
        const bytes=fs.readFileSync(f.file)
        if(fp(fs.statSync(f.file))!==f.fp)throw Error('source changed during read '+f.ref)
        const raw=bytes.toString('utf8'),docs=parse(raw,f,c),digest=sha(bytes),projection=sha(JSON.stringify(docs)),prior=old.get(f.ref)
        const complete=completeSourceLinks(raw,f.kind,docs)
        // Identical bytes retain the earlier observation, even after git
        // checkout or a metadata-only change. Never invent an earlier epoch.
        const observed=prior?.digest===digest&&Number.isSafeInteger(prior.observed_ms)?prior.observed_ms:Date.now()
        if(prior?.digest===digest&&prior.projection===projection){
          db.prepare('UPDATE sources SET fp=?,ord=? WHERE ref=?').run(f.fp,i,f.ref)
          putLineage.run(f.ref,observed,complete)
          stats.unchanged++;continue
        }
        if(prior)erase(f.ref)
        db.prepare('INSERT INTO sources VALUES(?,?,?,?,?,?)').run(f.ref,f.file,f.fp,digest,projection,i)
        putLineage.run(f.ref,observed,complete)
        for(let j=0;j<docs.length;j++){
          const {text,sourceLinks:links,sourceRanges:ranges,...meta}=docs[j],freq=termFreq(text),len=[...freq.values()].reduce((a,b)=>a+b,0)||1
          const pk=Number(db.prepare('INSERT INTO docs(source,idx,meta,body,len,id,status,kind) VALUES(?,?,?,?,?,?,?,?)').run(f.ref,j,JSON.stringify(meta),text,len,meta.id,meta.status,meta.kind).lastInsertRowid)
          for(const l of links??[])db.prepare('INSERT INTO message_links VALUES(?,?,?,?,?)').run(l.sid,l.seq,l.rawSha256,l.messageId??'',pk)
          for(const r of ranges??[])db.prepare('INSERT INTO message_ranges VALUES(?,?,?,?)').run(r.sid,r.seqStart,r.seqEnd,pk)
          for(const [term,tf] of freq){insertPosting.run(term,pk,tf);bumpDf.run(term)}
          if(meta.kind==='event'&&meta.status==='active')for(const target of new Set(meta.supersedes??[]))if(target!==meta.id)db.prepare('INSERT INTO edges VALUES(?,?)').run(pk,target)
        }
        stats.changed++
      }
      db.prepare('DELETE FROM df WHERE n<=0').run()
      const rows=db.prepare('SELECT ref,digest,projection,ord FROM sources ORDER BY ord').all()
      const corpusSha256=sha(JSON.stringify([version,rows,vs]))
      const generation=prev?.corpusSha256===corpusSha256?prev:{indexRevision:randomUUID(),activatedAtMs:Date.now(),corpusSha256,hashContract:version}
      refreshHidden(db,vs);put(db,'lineage_complete',!db.prepare('SELECT 1 FROM sources s LEFT JOIN source_lineage l ON l.ref=s.ref WHERE l.ref IS NULL LIMIT 1').get());put(db,'voids',vs);put(db,'generation',generation);put(db,'health',{state:'ready',checkedAt:Date.now(),...stats});db.exec('COMMIT');began=false
    }catch(e){if(began)db.exec('ROLLBACK');put(db,'health',{state:'stale',checkedAt:Date.now(),error:String(e.message??e).slice(0,500)});throw e}
  }
  close(){this.db.close()}
}
function age(date){const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(String(date??''));return m?Math.max(0,(Date.now()-Date.UTC(+m[1],+m[2]-1,+m[3]))/86400000):null}
const weight=()=>{const n=Number(process.env.ARGENT_AUTO_DIGEST_WEIGHT??'.8');return Number.isFinite(n)&&n>0&&n<=1?n:.8}
export class Reader{
  constructor(c){this.c=c;this.db=open(c,false);this.eventAnchorCache=new Map();this.hasMessageRanges=null}
  tx(fn){this.db.exec('BEGIN');try{const x=fn();this.db.exec('COMMIT');return x}catch(e){this.db.exec('ROLLBACK');throw e}}
  state(){const db=this.db,generation=get(db,'generation'),health=get(db,'health',{state:'building'});return {generation,health}}
  hidden(){return new Set(this.db.prepare('SELECT id FROM effective_hidden').all().map(x=>x.id))}
  snapshot(known){return this.tx(()=>{const {db}=this,{generation,health}=this.state();if(!generation||known===generation.indexRevision)return {generation,health};const hidden=this.hidden();return {generation,health,inputs:db.prepare('SELECT ref, digest AS sha256 FROM sources ORDER BY ref').all(),docs:db.prepare('SELECT d.pk,d.meta FROM docs d JOIN sources s ON d.source=s.ref ORDER BY s.ord,d.idx').all().map(x=>{const d=JSON.parse(x.meta);return {...d,pk:x.pk,effectiveStatus:d.status==='active'&&hidden.has(d.id)?'superseded':d.status}})}})}
  hydrate(pks,revision,includeText=true){return this.tx(()=>this.hydrateInner(pks,revision,includeText))}
  hydrateInner(pks,revision,includeText){
    const {db}=this,g=get(db,'generation');if(g?.indexRevision!==revision)return []
    const out=[],checked=new Map(),sourceFiles=new Map(),stmt=db.prepare('SELECT d.pk,d.meta,'+(includeText?'d.body':'NULL AS body')+',s.file,s.fp,EXISTS(SELECT 1 FROM effective_hidden h WHERE h.id=d.id) AS hidden FROM docs d JOIN sources s ON d.source=s.ref WHERE d.pk=?')
    for(const pk of pks){
      const r=stmt.get(pk);if(!r)continue
      if(!checked.has(r.file)){let valid=false;try{valid=fp(fs.statSync(r.file))===r.fp}catch{}checked.set(r.file,valid)}
      if(!checked.get(r.file))continue
      const d=JSON.parse(r.meta);out.push({...d,pk:r.pk,effectiveStatus:d.status==='active'&&r.hidden?'superseded':d.status,...(includeText?{text:r.body}:{})})
      sourceFiles.set(r.pk,{file:r.file,fp:r.fp})
    }
    // P1-86 Phase 2: exact links and digest spans travel with the document so
    // the fusion layer can group same-source candidates without another query.
    const unique=[...new Set(out.map(d=>d.pk))]
    const links=new Map(),ranges=new Map()
    if(this.hasMessageRanges===null){
      this.hasMessageRanges=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_ranges'").get()
    }
    for(let i=0;i<unique.length;i+=400){
      const chunk=unique.slice(i,i+400),marks=chunk.map(()=>'?').join(',')
      for(const r of db.prepare('SELECT pk,sid,seq FROM message_links WHERE pk IN ('+marks+')').all(...chunk)){
        if(!links.has(r.pk))links.set(r.pk,[])
        links.get(r.pk).push({sid:r.sid,seq:r.seq})
      }
      if(this.hasMessageRanges)for(const r of db.prepare('SELECT pk,sid,seq_start,seq_end FROM message_ranges WHERE pk IN ('+marks+')').all(...chunk)){
        if(!ranges.has(r.pk))ranges.set(r.pk,[])
        ranges.get(r.pk).push({sid:r.sid,seqStart:r.seq_start,seqEnd:r.seq_end})
      }
    }
    for(const d of out){
      d.evidenceLinks=links.get(d.pk)??[]
      d.evidenceRanges=ranges.get(d.pk)??[]
      // An index built before Phase 2 has no source_sessions/source_windows.
      // Read the immutable event once (cached by the source fingerprint) so
      // legacy digests can still soft-fold; never guess a seq span from it.
      if(includeText&&d.kind==='event'&&(!Array.isArray(d.sourceSessions)||!Array.isArray(d.sourceWindows))){
        const source=sourceFiles.get(d.pk)
        const anchors=source?this.eventAnchors(source.file,source.fp):null
        if(anchors)d.sourceAnchors={links:[],ranges:d.sourceRanges??anchors.ranges,
          sessions:d.sourceSessions??anchors.sessions,windows:d.sourceWindows??anchors.windows}
      }
    }
    return out
  }
  eventAnchors(file,fpValue){
    const key=file+':'+fpValue
    if(this.eventAnchorCache.has(key))return this.eventAnchorCache.get(key)
    let value=null
    try{const event=JSON.parse(fs.readFileSync(file,'utf8'));value=sourceAnchors(event.source)}catch{}
    if(this.eventAnchorCache.size>=1000)this.eventAnchorCache.clear()
    this.eventAnchorCache.set(key,value)
    return value
  }
  search(query,options={}){
    return this.tx(()=>{
      const {db,c}=this,qf=termFreq(String(query).slice(0,800)),g=get(db,'generation')
      if(!g||!qf.size)return []
      const top=Math.max(0,Math.min(200,Math.trunc(options.topK??c.recallTopK??6))),out=[],now=Date.now()
      if(!top)return out
      const rawExact=String(query).trim(), exact=logicalPath(rawExact)?atlasRelative(c.repoRoot,rawExact):rawExact
      if(exact.length<=240&&/^[A-Za-z0-9._/#' -]+$/.test(exact)){
        const rows=db.prepare('SELECT d.pk FROM docs d JOIN sources s ON d.source=s.ref WHERE d.id=? OR s.ref=? ORDER BY s.ord,d.idx LIMIT 200').all(exact,exact)
        const docs=this.hydrateInner(rows.map(r=>r.pk),g.indexRevision,options.includeText!==false).filter(d=>!['archived','superseded'].includes(d.effectiveStatus))
        if(docs.length)return docs.slice(0,top).map(doc=>({doc,score:1,matched:1,retrieved_by:['exact']}))
      }
      const pageSize=Math.max(top,32)
      for(let offset=0;out.length<top;offset+=pageSize){
        const page=rankPage(db,qf,{top:pageSize,offset,now,digestWeight:weight()})
        if(!page.length)break
        const docs=this.hydrateInner(page.map(x=>x.pk),g.indexRevision,options.includeText!==false)
        const map=new Map(docs.map(d=>[d.pk,d]))
        for(const x of page)if(map.has(x.pk)&&out.length<top)out.push({doc:map.get(x.pk),score:x.score,matched:x.matched})
        if(page.length<pageSize||offset>=pageSize*3)break
      }
      return out
    })
  }
  messageCoverage({sid,seq,messageId,rawSha256,revision,eventTimeMs,appendObservedAt}={}){
    return this.tx(()=>{
      const {db}=this,g=get(db,'generation'),h=get(db,'health'),unknown=()=>({state:'unknown'})
      if(!g||g.indexRevision!==revision||h?.state!=='ready')return unknown()
      const room=String(sid).replace(/^session-/,'').toLowerCase()
      if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(room)||!/^[a-f0-9]{64}$/.test(rawSha256??''))return unknown()
      const native=typeof messageId==='string'&&/^[A-Za-z0-9._:-]{1,180}$/.test(messageId)
      const seqOk=Number.isSafeInteger(seq)&&seq>=0
      if(!native&&!seqOk)return unknown()
      const rows=native?db.prepare("SELECT pk FROM message_links WHERE sid=? AND message_id=? AND rawsha=?").all(room,messageId,rawSha256):
        db.prepare('SELECT pk FROM message_links WHERE sid=? AND seq=? AND rawsha=?').all(room,seq,rawSha256)
      const docs=this.hydrateInner([...new Set(rows.map(r=>r.pk))],revision,false).filter(d=>!['archived','superseded'].includes(d.effectiveStatus))
      if(docs.length)return {state:'linked',records:docs.map(d=>({id:d.id,ref:d.ref}))}
      // A stale, suppressed, contradictory or legacy ambiguous link is not
      // a proof of absence. The archive host alone supplies native observations.
      if(rows.length||!native||!seqOk)return unknown()
      if(db.prepare('SELECT 1 FROM message_links WHERE sid=? AND message_id=? LIMIT 1').get(room,messageId)||
         db.prepare("SELECT 1 FROM message_links WHERE sid=? AND seq=? AND message_id='' LIMIT 1").get(room,seq)||
         db.prepare("SELECT 1 FROM message_links WHERE sid=? AND rawsha=? AND message_id='' LIMIT 1").get(room,rawSha256))return unknown()
      const checkedAtMs=Date.now()
      if(!Number.isSafeInteger(eventTimeMs)||!Number.isSafeInteger(appendObservedAt)||eventTimeMs<0||
        appendObservedAt<eventTimeMs||appendObservedAt>checkedAtMs||checkedAtMs-eventTimeMs>=86400000)return unknown()
      // Every opaque source in this active generation must be older than the
      // verified native append. Later complete sources have exhaustive exact
      // links, already checked above. No keyword/search miss proves absence.
      if(!get(db,'lineage_complete',false)||
         db.prepare('SELECT 1 FROM source_lineage WHERE complete_links=0 AND observed_ms>=? LIMIT 1').get(eventTimeMs))return unknown()
      return {state:'unindexed',indexRevision:g.indexRevision,corpusSha256:g.corpusSha256,checkedAtMs,contract:'sqlite-source-lineage/v1'}
    })
  }
  shortTerm({limit=1,decisionOnly=false}={}){return this.tx(()=>{const {db}=this,g=get(db,'generation');if(!g)return [];const pks=[];for(const r of db.prepare("SELECT pk,body FROM docs WHERE kind='short_term' ORDER BY json_extract(meta,'$.date') DESC,pk").iterate()){if(!decisionOnly||/决定|确认|更正|偏好|答应|要求|他说|她说|约定|记住|定下/.test(r.body.slice(0,2000)))pks.push(r.pk);if(pks.length>=limit)break}return this.hydrateInner(pks,g.indexRevision,true)})}
  close(){this.db.close()}
}
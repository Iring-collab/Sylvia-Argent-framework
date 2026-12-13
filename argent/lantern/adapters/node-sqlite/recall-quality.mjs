export const keyOf=d=>JSON.stringify([d.ref,d.id])
export function active(d){return !!d&&!['superseded','archived'].includes(d.effectiveStatus??d.status)}
// RRF compares rank, not incompatible BM25 and cosine score scales.
export function fuseRecall(lexical,semantic,{limit=32,k=30}={}){
 const map=new Map()
 for(const [name,items,weight] of [['match',lexical,1],['semantic',semantic,.8]]){
  const seen=new Set()
  for(const [i,h] of items.entries()){
   if(!active(h.doc))continue
   const key=keyOf(h.doc);if(seen.has(key))continue;seen.add(key)
   const row=map.get(key)??{doc:h.doc,score:0,source:name,retrieved_by:[]}
   row.score+=weight/(k+i+1);row.retrieved_by.push(name);map.set(key,row)
  }
 }
 return [...map.values()].sort((a,b)=>b.score-a.score||keyOf(a.doc).localeCompare(keyOf(b.doc))).slice(0,limit)
}
// Strict exact references only. A missing link is unknown, not unindexed.
export function sourceLinks(source){
 if(!Array.isArray(source))return []
 // Legacy processTurn persisted a single sourceNote with fullwidth
 // semicolons, not separate array elements. Only accept its exact envelope.
 if(source.length===1&&typeof source[0]==='string'){
  const legacy=/^(Host 会话 (?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12} 第 (?:\d+|unknown) 回合（原始消息 seq \d+(?:,\s*\d+)*）)；用户原话逐字引用：「[\s\S]*」；(原文 sha256 [a-f0-9]{64}(?: [a-f0-9]{64})*)$/.exec(source[0])
  if(legacy)source=[legacy[1],legacy[2]]
 }
 // Historical writer explicitly stored the seq and SHA lists in the same
 // messages.map order. Accept that exact association, not inferred coverage.
 const notes=source.filter(x=>typeof x==='string'&&x.startsWith('Host 会话 '))
 const hashes=source.filter(x=>typeof x==='string'&&x.startsWith('原文 sha256 '))
 const ids=source.filter(x=>typeof x==='string'&&x.startsWith('原始消息 ID '))
 if(notes.length!==1||hashes.length!==1||ids.length>1)return []
 const m=/^Host 会话 ((?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) 第 (?:\d+|unknown) 回合（原始消息 seq (\d+(?:,\s*\d+)*)）$/i.exec(notes[0])
 const h=/^原文 sha256 ([a-f0-9]{64}(?: [a-f0-9]{64})*)$/.exec(hashes[0])
 if(!m||!h)return []
 const seqs=m[2].split(',').map(x=>Number(x.trim())),sha=h[1].split(' ')
 if(seqs.length!==sha.length||new Set(seqs).size!==seqs.length||seqs.some(x=>!Number.isSafeInteger(x)||x<0))return []
 const messageId=ids.length?/^原始消息 ID ([A-Za-z0-9._:-]{1,180})$/.exec(ids[0])?.[1]:undefined
 if(ids.length&&(!messageId||seqs.length!==1))return []
 const sid=m[1].replace(/^session-/i,'').toLowerCase()
 return seqs.map((seq,i)=>({sid,seq,rawSha256:sha[i],...(messageId?{messageId}:{})}))
}

// ---------------------------------------------------------------------------
// P1-86 Phase 2: source anchors and evidence clustering.
//
// Exact links (message_links) remain the only proof of a single original
// message.  Digest batches cannot quote every covered message, so they write
// a bounded (sid, seq_start..seq_end) span instead.  A span is a coverage
// hint for grouping, never an exact citation and never a negative claim.
const SID_SOURCE='[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const SID_RE=new RegExp('^'+SID_SOURCE+'$','i')
const RANGE_RE=new RegExp('^原始消息范围 (?:session-)?('+SID_SOURCE+') seq (\\d+)(?:-|\\.\\.)(\\d+)$','i')
const SESSION_RE=new RegExp('(?:Host 会话|会话)\\s+((?:session-)?'+SID_SOURCE+'(?:\\s*[,，、]\\s*(?:session-)?'+SID_SOURCE+')*)','gi')
const SID_ANY_RE=new RegExp('(?:session-)?('+SID_SOURCE+')','gi')
const ISO_TIME='(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:?\\d{2})?)'
const WINDOW_RE=new RegExp('时段\\s*'+ISO_TIME+'\\s*[–—~至-]\\s*'+ISO_TIME)
const LOCAL_TIME_RE=/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::(\d{2}))?\s*(CST|UTC|Z|[+-]\d{2}:?\d{2})?/i
const MAX_RANGE_SPAN=100000

export function sourceRanges(source){
 if(!Array.isArray(source))return []
 const out=[]
 for(const raw of source){
  if(typeof raw!=='string')continue
  const m=RANGE_RE.exec(raw.trim())
  if(!m)continue
  const seqStart=Number(m[2]),seqEnd=Number(m[3])
  if(!Number.isSafeInteger(seqStart)||!Number.isSafeInteger(seqEnd))continue
  if(seqStart<0||seqEnd<seqStart||seqEnd-seqStart>MAX_RANGE_SPAN)continue
  out.push({sid:m[1].toLowerCase(),seqStart,seqEnd})
 }
 return dedupe(out)
}

export function sourceSessions(source){
 if(!Array.isArray(source))return []
 const out=[]
 for(const raw of source){
  if(typeof raw!=='string')continue
  for(const head of raw.matchAll(SESSION_RE)){
   for(const m of head[1].matchAll(SID_ANY_RE))out.push(m[1].toLowerCase())
  }
 }
 return [...new Set(out)]
}

function parseIsoMs(value){
 const ms=Date.parse(value)
 return Number.isFinite(ms)?ms:null
}

function localIso(date,time,seconds,zone){
 const z=(zone??'CST').toUpperCase()
 const offset=z==='CST'?'+08:00':z==='UTC'||z==='Z'?'Z':z.replace(/^([+-]\d{2})(\d{2})$/,'$1:$2')
 return `${date}T${time}${seconds?':'+seconds:''}${offset}`
}

export function sourceWindows(source){
 if(!Array.isArray(source))return []
 const out=[]
 for(const raw of source){
  if(typeof raw!=='string')continue
  const w=WINDOW_RE.exec(raw)
  if(w){
   const startMs=parseIsoMs(w[1]),endMs=parseIsoMs(w[2])
   if(startMs!==null&&endMs!==null&&endMs>=startMs)out.push({startMs,endMs})
   continue
  }
  const l=LOCAL_TIME_RE.exec(raw)
  if(l){
   const ms=parseIsoMs(localIso(l[1],l[2],l[3],l[4]))
   if(ms!==null)out.push({startMs:ms,endMs:ms})
  }
 }
 return dedupe(out)
}

export function sourceAnchors(source){
 return {links:sourceLinks(source),ranges:sourceRanges(source),sessions:sourceSessions(source),windows:sourceWindows(source)}
}

function dedupe(items){
 const seen=new Set(),out=[]
 for(const item of items){
  const key=JSON.stringify(item)
  if(seen.has(key))continue
  seen.add(key);out.push(item)
 }
 return out
}

function normalizedText(value){
 return String(value??'').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu,'')
}

function bigrams(text){
 const out=new Set()
 if(text.length<2){if(text)out.add(text);return out}
 for(let i=0;i<text.length-1;i++)out.add(text.slice(i,i+2))
 return out
}

// How much of `part` is present in `whole`.  Used in one direction because a
// short turn is expected to be covered by a longer digest, not vice versa.
function containment(part,whole){
 const a=bigrams(part),b=bigrams(whole)
 if(!a.size||!b.size)return 0
 let hit=0
 for(const gram of a)if(b.has(gram))hit++
 return hit/a.size
}

function overlapStats(left,right){
 const a=bigrams(left),b=bigrams(right)
 const smaller=Math.min(a.size,b.size)
 if(!smaller)return {ratio:0,common:0,smaller:0}
 let common=0
 for(const gram of a)if(b.has(gram))common++
 return {ratio:common/smaller,common,smaller}
}

function docEvidence(doc){
 const anchors=doc?.sourceAnchors??{}
 const links=dedupe([
  ...(Array.isArray(doc?.evidenceLinks)?doc.evidenceLinks:[]),
  ...(Array.isArray(anchors.links)?anchors.links:[]),
 ].filter(x=>x&&typeof x.sid==='string'&&Number.isSafeInteger(x.seq)&&x.seq>=0)
  .map(x=>({sid:x.sid.toLowerCase(),seq:x.seq})))
 const ranges=dedupe([
  ...(Array.isArray(doc?.evidenceRanges)?doc.evidenceRanges:[]),
  ...(Array.isArray(anchors.ranges)?anchors.ranges:[]),
 ].filter(x=>x&&typeof x.sid==='string'&&Number.isSafeInteger(x.seqStart)&&Number.isSafeInteger(x.seqEnd)&&
   x.seqStart>=0&&x.seqEnd>=x.seqStart)
  .map(x=>({sid:x.sid.toLowerCase(),seqStart:x.seqStart,seqEnd:x.seqEnd})))
 const sessions=new Set([
  ...(Array.isArray(anchors.sessions)?anchors.sessions:[]),
  ...links.map(x=>x.sid),
 ])
 return {links,ranges,sessions}
}

function isDigestDoc(doc){
 const id=String(doc?.id??''),ref=String(doc?.ref??'')
 return id.startsWith('dsh-digest')||/(^|\/)dsh-digest[^/]*$/.test(ref)
}

function sameEvidence(a,b){
 for(const link of a.links){
  for(const range of b.ranges)if(link.sid===range.sid&&link.seq>=range.seqStart&&link.seq<=range.seqEnd)return true
 }
 for(const link of b.links){
  for(const range of a.ranges)if(link.sid===range.sid&&link.seq>=range.seqStart&&link.seq<=range.seqEnd)return true
 }
 for(const x of a.links)for(const y of b.links)if(x.sid===y.sid&&x.seq===y.seq)return true
 for(const x of a.ranges)for(const y of b.ranges){
  if(x.sid===y.sid&&x.seqStart<=y.seqEnd&&y.seqStart<=x.seqEnd)return true
 }
 return false
}

function dayKeys(value){
 if(!value)return []
 const text=String(value)
 if(/^\d{4}-\d{2}-\d{2}$/.test(text))return [text]
 const ms=Date.parse(text)
 if(!Number.isFinite(ms))return []
 const utc=new Date(ms).toISOString().slice(0,10)
 const cst=new Date(ms+8*3600e3).toISOString().slice(0,10)
 return [...new Set([utc,cst])]
}

function docTime(doc){
 const windows=Array.isArray(doc?.sourceWindows)?doc.sourceWindows:[]
 const ranges=[]
 const days=[]
 for(const w of windows){
  if(!w||!Number.isFinite(w.startMs)||!Number.isFinite(w.endMs))continue
  ranges.push({start:w.startMs,end:w.endMs})
  days.push(new Date(w.startMs).toISOString().slice(0,10))
  days.push(new Date(w.endMs).toISOString().slice(0,10))
 }
 const date=doc?.date
 if(date){
  const keys=dayKeys(date)
  for(const key of keys)days.push(key)
  if(/^\d{4}-\d{2}-\d{2}$/.test(String(date))){
   const start=Date.parse(String(date)+'T00:00:00Z')
   if(Number.isFinite(start))ranges.push({start,end:start+86400000})
  }else{
   const ms=Date.parse(String(date))
   if(Number.isFinite(ms))ranges.push({start:ms,end:ms})
  }
 }
 return days.length||ranges.length?{days:[...new Set(days)],ranges}:null
}

function timeCompatible(a,b){
 if(!a||!b)return false
 if(a.days.some(day=>b.days.includes(day)))return true
 for(const x of a.ranges)for(const y of b.ranges)if(x.start<y.end&&y.start<x.end)return true
 return false
}

function softFoldPair(a,b,threshold){
 if(isDigestDoc(a.doc)===isDigestDoc(b.doc))return false
 const ea=docEvidence(a.doc),eb=docEvidence(b.doc)
 if(![...ea.sessions].some(sid=>eb.sessions.has(sid)))return false
 if(!timeCompatible(docTime(a.doc),docTime(b.doc)))return false
 const left=normalizedText(a.doc?.text),right=normalizedText(b.doc?.text)
 if(!left||!right)return false
 const overlap=overlapStats(left,right)
 // A proportion alone lets a short, loosely related turn ride along with a
 // long digest.  Require a real absolute overlap as well.
 const required=Math.min(20,Math.ceil(overlap.smaller*.4))
 return overlap.ratio>=threshold&&overlap.common>=required
}

function sentences(text){
 return String(text??'').split(/(?<=[。！？!?；;\n])/u).map(x=>x.trim()).filter(Boolean)
}

export function evidenceAttachments(representative,others,{maxChars=160,duplicateThreshold=.8}={}){
 if(!representative?.doc||!Array.isArray(others))return []
 const repText=normalizedText(representative.doc.text)
 const out=[]
 for(const other of others){
  if(!other?.doc)continue
  const text=normalizedText(other.doc.text)
  if(!text)continue
  // Only skip when the other text is already covered by the representative.
  // The reverse direction is expected to be high for a short turn inside a
  // longer digest and must not hide the digest's extra information.
  const similarity=containment(text,repText)
  if(similarity>=duplicateThreshold)continue
  const unique=[]
  for(const sentence of sentences(other.doc.text)){
   const normalized=normalizedText(sentence)
   if(!normalized)continue
   if(containment(normalized,repText)>=.55)continue
   unique.push(sentence)
   if(unique.join(' ').length>=maxChars)break
  }
  const excerpt=unique.join(' ').slice(0,maxChars)
  if(excerpt)out.push({...other,excerpt,similarity})
 }
 return out
}

/**
 * Group candidates that describe the same source evidence.
 *
 * - Exact links and digest spans are unioned by shared (sid, seq) / overlap.
 * - Legacy digests without seq spans may soft-fold with a per-turn record only
 *   when the session, time window and text all agree.
 * - A cluster keeps the highest score; scores are never added across members.
 */
export function clusterEvidence(hits,{limit=32,softFold=true,softFoldThreshold=.25}={}){
 const list=[]
 const seenDocs=new Set()
 for(const hit of Array.isArray(hits)?hits:[]){
  if(!hit?.doc)continue
  const key=keyOf(hit.doc)
  if(seenDocs.has(key))continue
  seenDocs.add(key);list.push(hit)
 }
 if(!list.length)return []
 const evidence=list.map(hit=>docEvidence(hit.doc))
 const parent=list.map((_,i)=>i)
 const find=i=>{while(parent[i]!==i){parent[i]=parent[parent[i]];i=parent[i]}return i}
 const union=(i,j)=>{const a=find(i),b=find(j);if(a!==b)parent[b]=a}
 for(let i=0;i<list.length;i++)for(let j=i+1;j<list.length;j++){
  if(sameEvidence(evidence[i],evidence[j])||(softFold&&softFoldPair(list[i],list[j],softFoldThreshold)))union(i,j)
 }
 const groups=new Map()
 for(let i=0;i<list.length;i++){
  const root=find(i)
  if(!groups.has(root))groups.set(root,[])
  groups.get(root).push(i)
 }
 const clusters=[]
 for(const indexes of groups.values()){
  const members=indexes.map(i=>list[i]).sort((a,b)=>
   (b.score??0)-(a.score??0)||keyOf(a.doc).localeCompare(keyOf(b.doc)))
  const representative=members[0]
  let duplicate=members.length>1
  for(const member of members.slice(1)){
   const left=normalizedText(representative.doc?.text),right=normalizedText(member.doc?.text)
   if(!left||!right){duplicate=false;continue}
   const coverage=Math.min(containment(left,right),containment(right,left))
   if(coverage<.8)duplicate=false
  }
  clusters.push({
   score:representative.score??0,
   representative,
   members,
   relation:members.length===1?'single':duplicate?'duplicate':'complementary',
  })
 }
 clusters.sort((a,b)=>(b.score??0)-(a.score??0)||keyOf(a.representative.doc).localeCompare(keyOf(b.representative.doc)))
 return clusters.slice(0,Math.max(0,limit))
}

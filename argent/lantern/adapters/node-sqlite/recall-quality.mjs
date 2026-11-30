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
  const legacy=/^(DSH 会话 (?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12} 第 (?:\d+|unknown) 回合（原始消息 seq \d+(?:,\s*\d+)*）)；用户原话逐字引用：「[\s\S]*」；(原文 sha256 [a-f0-9]{64}(?: [a-f0-9]{64})*)$/.exec(source[0])
  if(legacy)source=[legacy[1],legacy[2]]
 }
 // Historical writer explicitly stored the seq and SHA lists in the same
 // messages.map order. Accept that exact association, not inferred coverage.
 const notes=source.filter(x=>typeof x==='string'&&x.startsWith('DSH 会话 '))
 const hashes=source.filter(x=>typeof x==='string'&&x.startsWith('原文 sha256 '))
 const ids=source.filter(x=>typeof x==='string'&&x.startsWith('原始消息 ID '))
 if(notes.length!==1||hashes.length!==1||ids.length>1)return []
 const m=/^DSH 会话 ((?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) 第 (?:\d+|unknown) 回合（原始消息 seq (\d+(?:,\s*\d+)*)）$/i.exec(notes[0])
 const h=/^原文 sha256 ([a-f0-9]{64}(?: [a-f0-9]{64})*)$/.exec(hashes[0])
 if(!m||!h)return []
 const seqs=m[2].split(',').map(x=>Number(x.trim())),sha=h[1].split(' ')
 if(seqs.length!==sha.length||new Set(seqs).size!==seqs.length||seqs.some(x=>!Number.isSafeInteger(x)||x<0))return []
 const messageId=ids.length?/^原始消息 ID ([A-Za-z0-9._:-]{1,180})$/.exec(ids[0])?.[1]:undefined
 if(ids.length&&(!messageId||seqs.length!==1))return []
 const sid=m[1].replace(/^session-/i,'').toLowerCase()
 return seqs.map((seq,i)=>({sid,seq,rawSha256:sha[i],...(messageId?{messageId}:{})}))
}

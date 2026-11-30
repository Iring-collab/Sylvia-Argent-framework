// Derived aggregate counters and set-oriented retrieval; call within a writer transaction.
export function installStats(db){
 db.exec(`CREATE TABLE IF NOT EXISTS corpus_stats(id INTEGER PRIMARY KEY CHECK(id=1),n INTEGER NOT NULL,total INTEGER NOT NULL);
 INSERT OR IGNORE INTO corpus_stats SELECT 1,COUNT(*),COALESCE(SUM(len),0) FROM docs;
 CREATE TRIGGER IF NOT EXISTS stats_insert AFTER INSERT ON docs BEGIN UPDATE corpus_stats SET n=n+1,total=total+NEW.len WHERE id=1; END;
 CREATE TRIGGER IF NOT EXISTS stats_delete AFTER DELETE ON docs BEGIN UPDATE corpus_stats SET n=n-1,total=total-OLD.len WHERE id=1; END;
 CREATE TRIGGER IF NOT EXISTS stats_update AFTER UPDATE OF len ON docs BEGIN UPDATE corpus_stats SET total=total+NEW.len-OLD.len WHERE id=1; END;
 CREATE TABLE IF NOT EXISTS effective_hidden(id TEXT PRIMARY KEY) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS void_pairs(source_id TEXT NOT NULL,target_id TEXT NOT NULL,PRIMARY KEY(source_id,target_id)) WITHOUT ROWID;`)
}
export function refreshHidden(db,voids){
 db.exec('DELETE FROM void_pairs; DELETE FROM effective_hidden;')
 const add=db.prepare('INSERT OR IGNORE INTO void_pairs VALUES(?,?)')
 for(const v of voids){const [from,to]=JSON.parse(v);add.run(from,to)}
 db.exec(`INSERT OR IGNORE INTO effective_hidden SELECT e.target FROM edges e JOIN docs d ON d.pk=e.pk LEFT JOIN void_pairs v ON v.source_id=d.id AND v.target_id=e.target WHERE v.source_id IS NULL`)
}
// One indexed posting join, one group-by, one bounded result page; no corpus-wide COUNT/SUM or per-candidate SQL.
export function rankPage(db,qf,{top=20,offset=0,now=Date.now(),digestWeight=.8}={}){
 if(!qf.size||top<=0)return []
 const {n,total}=db.prepare('SELECT n,total FROM corpus_stats WHERE id=1').get()
 if(!n)return []
 const avg=total/n||1
 if(qf.size===1){
  const [[term,tf]]=[...qf],df=db.prepare('SELECT n FROM df WHERE term=?').get(term)?.n??0
  if(!df)return []
  const idf=Math.log(1+(n-df+.5)/(df+.5))*Math.min(tf,3)
  return db.prepare(`SELECT p.pk,1 matched,?*(p.tf*2.2/(p.tf+1.2*(0.25+0.75*d.len/?))) * CASE d.status WHEN 'active' THEN 1.15 WHEN 'superseded' THEN 0.55 ELSE 1.0 END * CASE d.kind WHEN 'short_term' THEN 1.25 ELSE 1.0 END * CASE WHEN substr(d.id,1,11)='dsh-digest-' THEN ? ELSE 1.0 END * CASE WHEN d.date_jd IS NOT NULL THEN 1+0.35*exp(-max(0,(?/86400000.0+2440587.5-d.date_jd))/240.0) ELSE 1.0 END score FROM postings p JOIN docs d ON d.pk=p.pk JOIN sources src ON src.ref=d.source WHERE p.term=? AND NOT(d.kind='event' AND (d.status IN ('archived','superseded') OR (d.status='active' AND EXISTS(SELECT 1 FROM effective_hidden h WHERE h.id=d.id)))) ORDER BY score DESC,src.ord,d.idx LIMIT ? OFFSET ?`).all(idf,avg,digestWeight,now,term,top,offset)
 }
 const terms=JSON.stringify([...qf].map(([term,tf])=>[term,Math.min(tf,3)]))
 return db.prepare(`WITH q AS (SELECT json_extract(value,'$[0]') term,json_extract(value,'$[1]') qtf FROM json_each(?)),
 scores AS (SELECT p.pk, SUM(ln(1.0+(?-f.n+0.5)/(f.n+0.5)) * (p.tf*2.2/(p.tf+1.2*(0.25+0.75*d.len/?)))*q.qtf) raw,COUNT(*) matched
 FROM q JOIN df f ON f.term=q.term JOIN postings p ON p.term=q.term JOIN docs d ON d.pk=p.pk
 WHERE NOT (d.kind='event' AND (d.status IN ('archived','superseded') OR (d.status='active' AND EXISTS(SELECT 1 FROM effective_hidden h WHERE h.id=d.id)))) GROUP BY p.pk HAVING COUNT(*)>=?),
 ranked AS (SELECT s.pk,s.matched, s.raw * CASE d.status WHEN 'active' THEN 1.15 WHEN 'superseded' THEN 0.55 ELSE 1.0 END * CASE d.kind WHEN 'short_term' THEN 1.25 ELSE 1.0 END * CASE WHEN substr(d.id,1,11)='dsh-digest-' THEN ? ELSE 1.0 END * CASE WHEN d.date_jd IS NOT NULL THEN 1+0.35*exp(-max(0,(?/86400000.0+2440587.5-d.date_jd))/240.0) ELSE 1.0 END score,src.ord,d.idx
 FROM scores s JOIN docs d ON d.pk=s.pk JOIN sources src ON src.ref=d.source)
 SELECT pk,score,matched FROM ranked ORDER BY score DESC,ord,idx LIMIT ? OFFSET ?`).all(terms,n,avg,Math.max(1,Math.ceil(qf.size/12)),digestWeight,now,top,offset)
}

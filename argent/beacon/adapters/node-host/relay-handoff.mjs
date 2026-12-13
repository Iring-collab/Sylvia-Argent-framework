/** BEACON 可选人工交接参考模块。调用方负责身份授权、目录配置及通知接入；公开 Relay 默认不挂载这些路由。 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const ROOT = process.env.ARGENT_RELAY_ROOT
if (!ROOT || !path.isAbsolute(ROOT)) throw Error('explicit ARGENT_RELAY_ROOT required')
const RELAY_DB = path.join(ROOT, 'relay.db')
const PRINCIPAL_LABEL = {
  operator: '你',
  codex: 'Codex',
  dsh: 'Host',
  'github-bridge': 'GPT 端',
}
let _relay = null
function relayDb() {
  if (_relay) return _relay
  try {
    _relay = new DatabaseSync(RELAY_DB, { readOnly: true })
  } catch {
    _relay = null
  }
  return _relay
}
function routeOf(rec) {
  const msgId = String(rec.msg ?? rec.source_msg_id ?? '')
  if (!msgId) return null
  const db = relayDb()
  if (!db) return null
  try {
    const m = db.prepare('select source_principal, kind from message where id = ?').get(msgId)
    if (!m) return null
    const to = db
      .prepare('select recipient from delivery where message_id = ?')
      .all(msgId)
      .map((r) => PRINCIPAL_LABEL[r.recipient] ?? r.recipient)
    return {
      from: PRINCIPAL_LABEL[m.source_principal] ?? m.source_principal,
      to: to.length ? to.join('、') : null,
      kind: m.kind,
      msg: msgId.slice(0, 8),
    }
  } catch {
    return null
  }
}

const BASE = path.join(ROOT, 'handoff')
const DIRS = {
  pending: path.join(BASE, 'pending'),
  taken: path.join(BASE, 'taken'),
  done: path.join(BASE, 'done'),
}
const LOG = path.join(BASE, 'handoff.log')
const NEED_LABEL = { judge: '等你判断', action: '等你授权', notify: '知会' }
const DECISION_LABEL = { approve: '同意执行', reject: '否决', defer: '先放着', ack: '知道了' }

function readDir(state) {
  let names = []
  try {
    names = fs.readdirSync(DIRS[state]).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
  const rows = []
  for (const n of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(DIRS[state], n), 'utf8'))
      if (!/^[A-Za-z0-9._:-]{1,180}$/.test(record.id ?? '') || !Object.hasOwn(NEED_LABEL, record.needs ?? 'notify') || (record.decision && !Object.hasOwn(DECISION_LABEL, record.decision))) continue
      const route = routeOf(record)
      rows.push({ ...record, _route: route, state, file: n })
    } catch {
      /* 坏文件不挡整页，页面上少一条好过 500 */
    }
  }
  rows.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
  return rows
}

export function handoffCounts() {
  return { pending: readDir('pending').length, taken: readDir('taken').length, done: readDir('done').length }
}

export function pendingCount() {
  return handoffCounts().pending
}

export function listHandoffs(limit = 200) {
  return {
    pending: readDir('pending').slice(0, limit),
    taken: readDir('taken').slice(0, 50),
    done: readDir('done').slice(0, 20),
    counts: handoffCounts(),
  }
}

function findIn(state, id) {
  return readDir(state).find((r) => r.id === id || r.file === `${id}.json`)
}

function move(rec, to, mut) {
  const src = path.join(DIRS[rec.state], rec.file)
  const dst = path.join(DIRS[to], rec.file)
  fs.mkdirSync(DIRS[to], { recursive: true })
  const out = { ...rec, ...mut }
  delete out.state
  delete out.file
  fs.writeFileSync(dst, `${JSON.stringify(out, null, 2)}\n`)
  fs.unlinkSync(src)
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ui-${to} ${rec.id} by ${mut.decided_by ?? mut.taken_by ?? 'operator'}\n`)
  } catch {
    /* 台账不挡动作 */
  }
  return out
}

export function sameOrigin(req) {
  const host = String(req.headers.host ?? '')
  const src = req.headers.origin || req.headers.referer
  if (!src) return false
  try {
    return new URL(src).host === host
  } catch {
    return false
  }
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

function page() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>等你处理 · Relay</title>
<style>
:root{--bg:#0f1115;--card:#171a21;--line:#262a33;--dim:#8b93a3;--fg:#e6e9ef;--accent:#5b8cff;
--judge:#ff6b6b;--action:#f0a04b;--notify:#8b93a3;--ok:#4ec98b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header{position:sticky;top:0;z-index:5;background:rgba(15,17,21,.94);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);padding:10px 14px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
header h1{font-size:16px;margin:0}
header a{color:var(--dim);text-decoration:none;font-size:13px}
header a:hover{color:var(--fg)}
.count{color:var(--dim);font-size:13px}
main{padding:14px;max-width:920px;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:13px;margin-bottom:12px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tag{font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid currentColor}
.t-judge{color:var(--judge)}.t-action{color:var(--action)}.t-notify{color:var(--notify)}
.id{font-family:ui-monospace,monospace;font-size:11px;color:#5f6776}
.time{font-size:12px;color:var(--dim)}
.route{font-size:12px;color:#9aa3b4;margin:2px 0 8px;letter-spacing:.02em}.route b{color:#dfe5ef;font-weight:600}.route .route-k{color:#5f6776;margin-left:8px;font-family:ui-monospace,monospace;font-size:11px}
.brief{font-size:15px;line-height:1.7;margin:9px 0 6px;color:#eef1f6}
.why{margin:0 0 8px;color:#8b93a3;font-size:12.5px}
.body{white-space:pre-wrap;max-height:260px;overflow:auto;background:#12151b;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:12.5px;color:#b9c0cd}
button{background:var(--card);border:1px solid var(--line);color:var(--fg);border-radius:8px;padding:6px 13px;font-size:13px;cursor:pointer;font-family:inherit}
button:hover{border-color:var(--accent)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.ok{border-color:#2f6b4e;color:var(--ok)}
button.no{border-color:#6b2f2f;color:#ff8a8a}
textarea{width:100%;margin-top:9px;background:#12151b;color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:8px;font:inherit;font-size:13px;resize:vertical;min-height:52px}
.acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:9px}
.empty{color:var(--dim);text-align:center;padding:40px 0}
h2{font-size:13px;color:var(--dim);margin:22px 0 10px;font-weight:500;letter-spacing:.04em}
details summary{cursor:pointer;color:var(--dim);font-size:12.5px}
.decided{opacity:.62}
.decided .brief{font-size:14px}
</style></head><body>
<header><h1>等你处理</h1><a href="/ui">← 回消息</a><span class="count" id="cnt"></span>
<span class="time" style="margin-left:auto">点按钮就会记下来并发给我，不用另外说</span></header>
<main id="list"><div class="empty">加载中…</div></main>
<script>
var NEED=${JSON.stringify(NEED_LABEL)}, DEC=${JSON.stringify(DECISION_LABEL)}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function t(iso){if(!iso)return '';try{return esc(new Date(iso).toLocaleString('zh-CN',{hour12:false}))}catch(e){return ''}}
function acts(id,need,state){
  if(state==='done'){return '<div class="acts"><button onclick="restore(\\''+id+'\\')">撤回，放回待处理</button></div>'}
  var n=need||'notify'
  var h='<textarea id="note-'+id+'" placeholder="要说的话（可以不填）"></textarea><div class="acts">'
  if(n==='judge'){
    h+='<button class="ok" onclick="decide(\\''+id+'\\',\\'approve\\')">同意</button>'
     + '<button class="no" onclick="decide(\\''+id+'\\',\\'reject\\')">不同意</button>'
  } else if(n==='action'){
    h+='<button class="ok" onclick="decide(\\''+id+'\\',\\'approve\\')">授权，去办</button>'
     + '<button class="no" onclick="decide(\\''+id+'\\',\\'reject\\')">先别动</button>'
  } else {
    h+='<button class="primary" onclick="decide(\\''+id+'\\',\\'ack\\')">知道了</button>'
  }
  h+='<button onclick="decide(\\''+id+'\\',\\'defer\\')">先放着</button></div>'
  return h
}
function card(r){
  var need=r.needs||'notify'
  var raw=String(r.body||'')
  var brief=r.brief || (raw.slice(0,140)+(raw.length>140?'…':''))
  var state=r.state||'pending'
  var head='<div class="row"><span class="tag t-'+need+'">'+(NEED[need]||need)+'</span>'
    + '<span class="time">'+t(r.created_at)+'</span>'
    + (state==='done' ? '<span class="time">· '+(DEC[r.decision]||r.decision||'已处理')+' '+t(r.decided_at)+'</span>' : '')
    + '<span style="flex:1"></span><span class="id">'+esc(r.id)+'</span></div>'
  var rt=r._route
  var FROM_LABEL={'relay':'Relay 消息板','wake':'唤醒线','host-web':'Host 网页会话','todo-export-guard':'Host 导出守卫','host':'宿主'}
  var routeLine
  if(rt){
    routeLine='<div class="route">来自 <b>'+esc(rt.from)+'</b> → 交给 <b>'+esc(rt.to||'未指定')+'</b>'
      + '<span class="route-k">' + esc(rt.kind||'')+' · '+esc(rt.msg)+'</span></div>'
  }else{
    var fm=FROM_LABEL[r.from]||r.from||'未记录'
    if(/^\\d+$/.test(String(r.source_msg_id||''))) fm='GPT 端（GitHub 评论）'
    routeLine='<div class="route">来自 <b>'+esc(fm)+'</b> → 交给你'
      +(r.source_msg_id?'<span class="route-k">原文 '+esc(String(r.source_msg_id).slice(0,18))+'</span>':'')+'</div>'
  }
  return '<div class="card'+(state==='done'?' decided':'')+'" data-id="'+esc(r.id)+'">'+head+routeLine
    + '<div class="brief">'+esc(brief)+'</div>'
    + (r.why?'<div class="why">卡在哪：'+esc(r.why)+'</div>':'')
    + (r.decision_note?'<div class="why">你说过：'+esc(r.decision_note)+'</div>':'')
    + '<details><summary>展开原文（'+raw.length+' 字）</summary><div class="body">'+esc(raw)+'</div></details>'
    + acts(esc(r.id),need,state) + '</div>'
}
async function load(){
  var res=await fetch('/ui/handoff/list',{cache:'no-store'})
  if(!res.ok){document.getElementById('list').innerHTML='<div class="empty">读取失败，或会话已过期（回消息页重新登录）</div>';return}
  var d=await res.json()
  var p=d.pending||[], tk=d.taken||[], dn=d.done||[]
  document.getElementById('cnt').textContent='待接手 '+(p.length+tk.length)+' · 已处理 '+((d.counts&&d.counts.done)||dn.length)
  var h=''
  if(!p.length&&!tk.length) h='<div class="empty">没有等你处理的事</div>'
  if(p.length) h+=p.map(card).join('')
  if(tk.length) h+='<h2>已认领，还没处理</h2>'+tk.map(card).join('')
  if(dn.length) h+='<h2>已处理（可撤回）</h2>'+dn.map(card).join('')
  document.getElementById('list').innerHTML=h
}
async function post(url,payload){
  var res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})
  if(!res.ok){alert('操作失败：'+(await res.text()).slice(0,150));return false}
  await load();return true
}
function decide(id,decision){
  var el=document.getElementById('note-'+id)
  post('/ui/handoff/decide',{id:id,decision:decision,note:el?el.value:''})
}
function restore(id){ post('/ui/handoff/restore',{id:id}) }
load()
</script></body></html>`
}

async function sendNote(ctx, rec, decision, note) {
  if (!ctx?.postMessage || !Array.isArray(ctx.handoffRecipients) || !ctx.handoffRecipients.length) return null
  try {
    const body = [
      `[handoff ${decision}] ${rec.id}`,
      rec.brief ? `摘要：${rec.brief}` : '',
      note ? `操作者留言：${note}` : '',
      `决定：${DECISION_LABEL[decision] ?? decision}`,
    ].filter(Boolean).join('\n')
    return await ctx.postMessage('operator', {
      source_msg_id: `handoff-${rec.id}-${decision}-${Date.now()}`,
      kind: 'note',
      body,
      to: ctx.handoffRecipients,
    })
  } catch {
    return null
  }
}

export function handleHandoff(p, req, res, session, json, readBody, ctx) {
  if (!session || session.principal !== 'operator') { json(403, {error:'forbidden'}); return true }
  if (p === '/ui/handoff' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(page())
    return true
  }
  if (p === '/ui/handoff/list' && req.method === 'GET') {
    json(200, { ok: true, ...listHandoffs() })
    return true
  }
  if (req.method === 'POST' && !sameOrigin(req)) {
    json(403, { error: 'csrf_origin_rejected' })
    return true
  }

  if (p === '/ui/handoff/take' && req.method === 'POST') {
    return readBody().then((raw) => {
      let id = ''
      try {
        id = String(JSON.parse(raw).id ?? '')
      } catch {
        return json(400, { error: 'bad_json' })
      }
      const rec = findIn('pending', id)
      if (!rec) return json(404, { error: 'not_found' })
      const out = move(rec, 'taken', { taken_by: `ui:${session?.principal ?? '?'}`, taken_at: new Date().toISOString() })
      return json(200, { ok: true, record: out })
    })
  }

  if (p === '/ui/handoff/decide' && req.method === 'POST') {
    return readBody().then(async (raw) => {
      let payload = {}
      try {
        payload = JSON.parse(raw)
      } catch {
        return json(400, { error: 'bad_json' })
      }
      const id = String(payload.id ?? '')
      const decision = String(payload.decision ?? '')
      const note = String(payload.note ?? '').slice(0, 2000)
      if (!id) return json(400, { error: 'id_required' })
      if (!Object.hasOwn(DECISION_LABEL,decision)) return json(400, { error: 'bad_decision' })
      const rec = findIn('pending', id) ?? findIn('taken', id)
      if (!rec) return json(404, { error: 'not_found' })
      const out = move(rec, 'done', {
        decision,
        decision_note: note || null,
        decided_at: new Date().toISOString(),
        decided_by: `ui:${session?.principal ?? '?'}`,
      })
      const delivery = await sendNote(ctx, rec, decision, note)
      return json(200, { ok: true, record: out, notified: Boolean(delivery) })
    })
  }

  if (p === '/ui/handoff/restore' && req.method === 'POST') {
    return readBody().then((raw) => {
      let id = ''
      try {
        id = String(JSON.parse(raw).id ?? '')
      } catch {
        return json(400, { error: 'bad_json' })
      }
      const rec = findIn('done', id)
      if (!rec) return json(404, { error: 'not_found' })
      const back = { ...rec }
      for (const k of ['decision', 'decision_note', 'decided_at', 'decided_by', 'done_at', 'done_by']) delete back[k]
      fs.writeFileSync(path.join(DIRS.pending, rec.file), `${JSON.stringify(back, null, 2)}\n`)
      fs.unlinkSync(path.join(DIRS.done, rec.file))
      try {
        fs.appendFileSync(LOG, `${new Date().toISOString()} ui-restored ${rec.id} by operator\n`)
      } catch {
        /* 台账不挡动作 */
      }
      return json(200, { ok: true, record: back })
    })
  }

  return false
}

/**
 * SILVERLINE 1.63 / P2-11 — source-backed, host-independent conversation focus.
 *
 * A room title is the primary TOPIC cue. A validated BEACON task anchor is
 * separate: a title never creates a todo, lease, execution grant or ownership.
 * Caller must supply a verified, authorized title from the active session's
 * metadata store. No Host path or API is assumed here.
 */
export const CONVERSATION_FOCUS_VERSION = '1.65.0'
const MAX_TITLE = 160
const MAX_TEXT = 175
const strip = (v, limit) => String(v ?? '')
  .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
  .replace(/\s+/g,' ').trim().slice(0,limit)
const SID=/^(?:session-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const GENERIC_TITLE=/^(新对话|新会话|未命名|untitled|new chat|new session|chat|聊天)(?:\s*\d+)?$/i

function fingerprint(value) {
  let n=2166136261
  for (const char of value) { n^=char.codePointAt(0); n=Math.imul(n,16777619) }
  return (n>>>0).toString(16).padStart(8,'0')
}

/** @returns {object} text/source/revision or a reason explaining why empty. */
export function projectConversationFocus({
  sessionId, titleRecord = null, taskAnchor = null, recentUserTurns = [],
  targetAuthorized = false, nowMs = Date.now(), maxChars = 520,
} = {}) {
  const empty=(reason)=>({text:'',sourceRefs:[],topic:'',taskId:null,revisionKey:null,reason})
  const sid=String(sessionId??'')
  if(!SID.test(sid)||targetAuthorized!==true)return empty('untrusted_target')
  if(!Number.isFinite(nowMs))return empty('invalid_time')
  const cap=Number.isSafeInteger(maxChars)?Math.max(0,Math.min(1200,maxChars)):520
  if(cap<80)return empty('budget_too_small')
  const titleOk=titleRecord?.verified===true && titleRecord?.authorized===true
    && titleRecord?.sessionId===sid && typeof titleRecord?.sourceRef==='string'
    && titleRecord.sourceRef.startsWith('session:'+sid+'/')
    && Number.isFinite(titleRecord?.readAtMs) && titleRecord.readAtMs<=nowMs+60_000
    && nowMs-titleRecord.readAtMs<=24*60*60_000
  const title=titleOk?strip(titleRecord.title,MAX_TITLE):''
  const topic=title && !GENERIC_TITLE.test(title)?title:''
  const refs=topic?[titleRecord.sourceRef]:[]
  const taskOk=taskAnchor?.sourceVerified===true && taskAnchor?.sessionId===sid
    && strip(taskAnchor?.taskId,120) && taskAnchor?.authorized===true
    && typeof taskAnchor.sourceRef==='string' && taskAnchor.sourceRef.trim().length>0
  let taskId=taskOk?strip(taskAnchor.taskId,120):null
  const lines=['〔本房间关注话题 · 只读线索，标题不构成执行授权〕']
  if(topic)lines.push('房间标题：'+topic)
  if(taskId){
    lines.push('已核验任务：'+taskId)
    const goal=strip(taskAnchor.goal,MAX_TEXT)
    const next=strip(taskAnchor.nextStep,MAX_TEXT)
    if(goal && goal!==topic)lines.push('任务目标：'+goal)
    if(next)lines.push('已核验下一步：'+next)
    refs.push(taskAnchor.sourceRef)
  }
  // Only a local HUMAN message may serve as an *unbound* conversational cue.
  // Never infer execution rights or cross-room work from this excerpt.
  if(!topic&&!taskId){
    const candidates=Array.isArray(recentUserTurns)?recentUserTurns:[]
    const last=candidates.filter(x=>x?.role==='user'&&x?.humanVerified===true
      && x?.authorized===true&&x?.sessionId===sid&&x?.sourceVerified===true
      && x?.automated!==true&&x?.delegated!==true&&
      typeof x?.sourceRef==='string'&&x.sourceRef.startsWith('session:'+sid+'/')
      && Number.isFinite(x?.occurredAtMs)&&x.occurredAtMs<=nowMs+60_000)
      .sort((a,b)=>b.occurredAtMs-a.occurredAtMs)[0]
    if(last){
      const excerpt=strip(last.text,MAX_TEXT)
      if(excerpt){lines.push('最近真人对话：'+excerpt);refs.push(last.sourceRef)}
    }
  }
  if(lines.length===1)return empty('no_verified_topic_or_task')
  const tail='〔仅供理解当前话题；任务执行仍以当前用户指令和授权为准。〕'
  let output=[...lines,tail].join('\n')
  // Never silently truncate provenance or tail. Prefer title, then task,
  // then the most recent dialogue. Drop optional detail lines as a unit.
  while(output.length>cap&&lines.length>2){
    lines.splice(lines.length-1,1)
    output=[...lines,tail].join('\n')
  }
  if(output.length>cap)return empty('topic_exceeds_budget')
  const revisionKey='focus-v163:'+sid+':'+fingerprint(output+refs.join('|'))
  return {version:CONVERSATION_FOCUS_VERSION,text:output,sourceRefs:refs,
    topic,taskId,revisionKey,reason:topic?'verified_session_title'
      :taskId?'verified_task_anchor':'verified_local_user_turn',
    titleUsed:Boolean(topic),taskUsed:Boolean(taskId)}
}

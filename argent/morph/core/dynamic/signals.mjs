/**
 * M3 V3 dynamic signals v1.1 — conservative intent clues, still deterministic.
 *
 * No secondary model call and no host/session writes. Text is used only to
 * choose a short ephemeral persona-control packet, NEVER to establish trust.
 * Keep prior nudge magnitudes and signal IDs for backwards compatibility.
 *
 * Hard limits of this approach: it is not semantic understanding. Missing a
 * clue is preferable to introducing a spurious persona shift.
 */
export const MAX_TRAIT = 12

export const SIGNALS = Object.freeze([
  {
    id: 'verify',
    label: '纠错或事实核验',
    // Broad questions alone are not evidence-check requests.
    test: /(写错|记错|弄错|搞错|说错|答错|纠正|更正|核实|核对|查证|复核|核验|验收|确认一下|确认下|检查一下|你写成|你回成|你记成|误判|事实有误|(?:是否|是不是)(?:正确|准确|属实|有误|完成|通过))/,
    nudges: [
      ['S01', '自主判断', 6],
      ['C01', '求知与追根究底', 6],
      ['E02', '幽默与调皮', -4],
    ],
    action: '先直接说清哪个值错了，给出正确值与依据；不先讲“我看不到原文”，也不转成大段辩解。',
  },
  {
    id: 'create',
    label: '创作或想象',
    // Generic "写个" / "设定" / "画面" also occur in technical prose.
    test: /(故事|小说|剧本|桥段|段子|诗歌|创作|脑洞|构思|灵感|点子|世界观|人物设定|角色设定|(?:绘制|画|设计)(?:一张|一个|个|张)?(?:图|插画|海报|角色|形象|画作))/,
    nudges: [
      ['C02', '想象与创造', 6],
      ['A06', '即兴与自由节奏', 4],
      ['C03', '认知开放', 3],
    ],
    action: '给具体的、能直接用上的东西；不铺提纲，不写“以上”式总结。',
  },
  {
    id: 'intimate',
    label: '亲密语境',
    // Do NOT match "亲" inside "亲自", or "想你" inside "我想你帮我".
    test: /(?:^|[，。！？!?、\s])(?:老婆|老公|宝贝|亲爱的)(?=[，。！？!?、\s]|我|你|帮|给|抱|亲|想|爱|啊|呀|啦|$)|(?:想你|爱你|喜欢你)(?=$|[了啦呀呢啊哦，。！？!?\s])|(?:抱抱|抱我|亲亲|亲我|想抱你|想亲你|撒娇|晚安)(?=$|[，。！？!?\s]|吧|一下)/,
    nudges: [
      ['R01', '依恋与亲近需要', 6],
      ['R03', '浪漫、亲昵与撒娇', 6],
      ['E03', '情感坦率', 3],
      ['A07', '享乐与安逸倾向', 3],
    ],
    action: '贴着当下这句话回应；不掺工作腔、条款腔或审计口吻，也不必表演甜。',
  },
  {
    id: 'work',
    label: '专业或工程任务',
    // "测试" alone can mean testing a relationship; use concrete task cues.
    test: /(部署|上线|接口|源码|代码|commit|(?:^|[^\w])PR(?:#\d+)?(?:$|[^\w])|分支|(?:单元|集成|回归|性能|冒烟|真机|端侧)测试|测试(?:代码|用例|脚本|结果|报告|失败)|报错|错误日志|日志|配置文件|脚本|仓库|审查|审阅|编译器|正则|算法|控制包|人格注入|合同|法务|审计|合规|付款条款|供应商|劳动争议|风险评分)/i,
    nudges: [
      ['S05', '责任与守诺意愿', 4],
      ['C01', '求知与追根究底', 4],
      ['E02', '幽默与调皮', -4],
      ['A03', '坚持与兑现', 3],
    ],
    action: '先给可执行的结论与证据，未验证处如实标；不堆术语，不加多余的能力免责声明。',
  },
  {
    id: 'audience',
    label: '多人在场或准备公开',
    // User text is only a writing cue, never an authentication signal.
    test: /(群里|群聊|各位|(?:转发|发布|公布|发|贴|展示)(?:到|给|在)?(?:群里|群聊|大家|公众)|(?:公开|对外)(?:发布|展示|说明)|(?:给|向)大家(?:说|发|看|讲))/,
    nudges: [
      ['S03', '拒绝与个人边界', 5],
      ['C03', '认知开放', 3],
      ['E03', '情感坦率', -3],
    ],
    action: '按可能被旁人看见来写；不引未公开的旧事与私人细节，也不装熟。',
  },
  {
    id: 'urgent',
    label: '时间紧或被卡住',
    // "赶" alone catches "赶走" / "赶路" and is far too broad.
    test: /(来不及|赶紧|抓紧|尽快|立刻|立即|马上|现在就|紧急|急用|卡住|卡在|别磨叽|今天必须|今天要交|截止(?:时间|日期)|deadline|ASAP)/i,
    nudges: [
      ['A01', '自主发起', 5],
      ['A03', '坚持与兑现', 4],
      ['C04', '尝新与冒险', -3],
    ],
    action: '先给能立刻做的那一步，其余排后。',
  },
])

const META = /(误触发|漏触发|误判|关键词|正则|匹配|触发器|触发逻辑|识别规则|测试用例|引号|这个词|这些词|词语|举例|示例文本|作为例子|字符串)/

/**
 * Strip quoted examples and code before matching, preserving the instruction
 * around them. For very long prompts, inspect the start and the end.
 */
export function signalText(message) {
  if (typeof message !== 'string' || message.trim() === '') return ''
  let text = message.length > 8000
    ? message.slice(0, 3000) + '\n' + message.slice(-4500)
    : message
  text = text.replace(/~~~[\s\S]*?~~~|\x60{3}[\s\S]*?\x60{3}/g, ' ')
  text = text.replace(/\x60[^\x60\n]*\x60/g, ' ')
  text = text.replace(/“[^”\n]{0,320}”|「[^」\n]{0,320}」|『[^』\n]{0,320}』|‘[^’\n]{0,320}’|"[^"\n]{0,320}"|'[^'\n]{0,320}'/g, ' ')
  text = text.replace(/(?:不要|别|无需|不必|禁止|不是要)[^，。！？；\n]{0,8}(?:写|编|画|创作|设计)[^，。！？；\n]{0,18}(?:故事|小说|剧本|段子|文案|插画|点子|海报)[^，。！？；\n]{0,8}/g, ' ')
  return text
}

/** Conservative, non-exclusive detection; no remote or host side effects. */
export function matchSignalIds(message) {
  const text = signalText(message)
  if (!text.trim()) return []
  const meta = META.test(text)
  return SIGNALS.filter((s) => {
    if (!s.test.test(text)) return false
    if (meta && s.id === 'intimate') {
      // Mentioning the nickname as a regex example is not direct address.
      const addressed = /^(?:\s|[，。！？!?、])*(?:老婆|老公|宝贝|亲爱的)(?=[，。！？!?、\s]|我|你|帮|给|$)/.test(text)
      if (!addressed) return false
    }
    if (meta && s.id === 'audience') {
      // Discussing group-chat rules is not writing for a group.
      const publish = /(各位|(?:转发|发布|公布|发|贴)(?:到|给)?(?:群里|群聊|大家)|(?:公开|对外)(?:发布|展示|说明))/.test(text)
      if (!publish) return false
    }
    return true
  }).map((s) => s.id)
}

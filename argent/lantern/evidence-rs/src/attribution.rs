//! Conservative attribution for explicit Chinese relations. This is a read-time
//! qualifier, not a preference writer, an action executor or a training label.
use super::*;
use regex_lite::Regex;
use std::collections::BTreeSet;
use std::sync::OnceLock;

macro_rules! pattern {
    ($re:literal) => {{
        static RX: OnceLock<Regex> = OnceLock::new();
        RX.get_or_init(|| Regex::new($re).expect("static evidence expression"))
    }};
}
fn has(t: &str, keys: &[&str]) -> bool {
    keys.iter().any(|k| t.contains(k))
}
fn hearsay(t: &str) -> bool {
    has(
        t,
        &[
            "转述",
            "听说",
            "据说",
            "声称",
            "告诉我",
            "据传",
            "传闻",
            "表示过",
            "说过",
            "提到过",
            "他说",
            "她说",
            "说：",
            "说:",
            "说我",
            "说自己",
            "说他",
            "说她",
            "引用",
            "代述",
            "据称",
        ],
    )
}
fn negative(t: &str) -> bool {
    has(
        t,
        &[
            "不曾",
            "没有",
            "没把",
            "并未",
            "尚未",
            "从未",
            "还没",
            "不要",
            "别再",
            "并非",
            "不喜欢",
            "不是",
            "并不",
            "未曾",
            "没发",
            "不打算",
            "未获",
            "不同意",
            "未同意",
            "不授权",
            "未授权",
            "不予",
            "没同意",
            "没批准",
            "未发",
            "不想",
            "没有要",
            "未能",
            "未执行",
            "不允许",
            "未批准",
            "不批准",
            "不撤",
            "没撤",
            "没取消",
            "不取消",
            "不能",
            "无需",
            "不必",
            "别取消",
            "别撤",
        ],
    )
}
fn conditional(t: &str) -> bool {
    has(
        t,
        &[
            "如果",
            "假如",
            "若",
            "除非",
            "万一",
            "是否",
            "假设",
            "一旦",
            "可能",
            "打个比方",
            "举例",
            "待确认",
            "？",
            "?",
            "看看能否",
        ],
    )
}
fn role(v: &V) -> &str {
    let who = match s(v, "role") {
        "" => s(v, "ftype"),
        r => r,
    };
    match who {
        "user" | "human" => "user",
        "assistant" | "model" => "assistant",
        "system" | "tool" => "system",
        _ => "unknown",
    }
}
fn actor(v: &V) -> &str {
    for k in ["actor", "speaker", "author"] {
        let x = s(v, k);
        if id_ok(x) {
            return x;
        }
    }
    role(v)
}
fn human(v: &V) -> bool {
    role(v) == "user"
        && matches!(s(v, "origin"), "" | "human" | "user")
        && !yes(v, "reported")
        && !yes(v, "simulated")
        && !yes(v, "anchor_redacted")
        && !yes(&v["fence_attribution"], "detected")
}
fn stage(t: &str) -> &'static str {
    if negative(t) || conditional(t) || hearsay(t) {
        return "unknown";
    }
    if has(
        t,
        &[
            "计划",
            "打算",
            "准备",
            "拟于",
            "将于",
            "预计",
            "准备要",
            "即将",
        ],
    ) {
        return "planned";
    }
    if has(t, &["建议", "提议", "考虑", "提案", "提请"]) {
        return "proposed";
    }
    if pattern!(r"^(我|本人)?(决定|确认|正式|现在|已|已经|明确)*(取消|撤回|撤销|收回)(了|此|该|原|这|上|先前|之前|对|本|授权|决定|选择|批准|计划|方案|许可|[。！!\s]|$)").is_match(t.trim()){
        return "revoked"
    }
    if has(t, &["验收通过", "已验收", "我验收", "通过验收", "确认验收"]) {
        return "accepted";
    }
    if has(
        t,
        &[
            "已执行",
            "执行完",
            "已完成",
            "已发给",
            "已发送",
            "已上线",
            "已启用",
            "部署完成",
            "交付完成",
        ],
    ) || (t.contains("已于") && has(t, &["启用", "上线", "交付", "发送", "发布"]))
    {
        return "executed";
    }
    if pattern!(r"^(我|本人)?(现|现在|确认|已|已经|正式|明确|决定)*(批准|同意|授权|拍板|采用|就选)")
        .is_match(t.trim())
    {
        return "approved";
    }
    "unknown"
}
fn clauses(t: &str) -> impl Iterator<Item = &str> {
    t.split(['，', ',', '。', '；', ';', '\n', '！', '!'])
        .map(str::trim)
        .filter(|x| !x.is_empty())
}
fn state_rows(v: &V) -> Vec<V> {
    let text = s(v, "text");
    if !human(v)
        || conditions::invalid(v)
        || hearsay(text)
        || conditional(text)
        || has(
            text,
            &["「", "」", "“", "”", "：", "如下", "不是我", "以为"],
        )
    {
        return vec![];
    }
    clauses(text)
        .filter_map(|x| {
            let status = stage(x);
            (status != "unknown").then(|| json!({"stage":status,"clause":x,"actor":actor(v)}))
        })
        .take(32)
        .collect()
}
pub(super) fn decisions(a: &V) -> Result<V> {
    let v = &a["record"];
    if !yes(a, "authorized")
        || !matches!(s(a, "audience"), "private" | "self" | "owner")
        || !yes(v, "verified")
        || !id_ok(s(v, "ptr"))
        || !id_ok(s(v, "revision"))
    {
        return Ok(json!({"events":[],"changesState":false}));
    }
    let events = state_rows(v);
    // These are independent observations. No implicit transition, last-write
    // wins, permission grant, preference update, M3 export or autonomous act.
    Ok(
        json!({"events":events,"origin":delivery::origin_for(v,s(a,"audience")),"changesState":false}),
    )
}

fn grade(kind: &str, reason: &str) -> V {
    json!({"grade":kind,"reason":reason})
}
fn insufficient(reason: &str) -> V {
    grade("insufficient", reason)
}
fn candidate(clause: &str, answer: &str) -> V {
    if negative(clause) || conditional(clause) {
        return insufficient("negated_or_conditional");
    }
    let state = stage(clause);
    if matches!(state, "planned" | "proposed") {
        json!({"grade":"qualified","reason":state,"fragment":clause,"state":state})
    } else if state == "approved" {
        json!({"grade":"qualified","reason":"approval_only","fragment":clause,"state":state})
    } else {
        json!({"grade":"direct","reason":"matched","fragment":answer,"state":state})
    }
}
fn named_line(t: &str) -> (&str, &str) {
    if let Some((name, body)) = t.split_once(['：', ':']) {
        if id_ok(name) && name.chars().count() <= 32 {
            return (name, body.trim());
        }
    }
    ("", t.trim())
}
fn stem(t: &str) -> &str {
    t.trim()
        .trim_end_matches(['？', '?', '。', '！', '!', '吧', '啊', '呢', '的'])
        .trim_start_matches("请问")
}
fn preference(v: &V, target: &str) -> V {
    if !human(v) {
        return insufficient("wrong_speaker");
    }
    let first = target == "我";
    for t in s(v, "text").lines() {
        let (speaker, body) = named_line(t);
        let Some((who, what)) = body.split_once("喜欢") else {
            continue;
        };
        if hearsay(body) || negative(body) || conditional(body) || what.is_empty() {
            continue;
        }
        let subject = if who == "我" || who.is_empty() {
            if !speaker.is_empty() {
                speaker
            } else {
                actor(v)
            }
        } else {
            who
        };
        if if first {
            !speaker.is_empty() || who != "我" || subject != actor(v)
        } else {
            target != subject
        } {
            continue;
        }
        let value = what
            .trim_start_matches(['喝', '吃', '用', '的'])
            .split("这种")
            .next()
            .unwrap_or_default()
            .trim_end_matches('。');
        if value.is_empty() {
            continue;
        }
        return json!({"grade":"direct","reason":"speaker_and_subject","subject":subject,"speaker":subject,"fragment":value});
    }
    insufficient("wrong_subject")
}
fn transfer(v: &V, q: &str) -> V {
    let Some((_, request)) = q.split_once(['把', '将']) else {
        return insufficient("missing_action");
    };
    let Some((object, to)) = pattern!(r"(?:发送给|发给|送给|交给|转给)")
        .find(request)
        .map(|m| (&request[..m.start()], stem(&request[m.end()..])))
    else {
        return insufficient("missing_target");
    };
    if object.is_empty() || to.is_empty() {
        return insufficient("missing_target");
    }
    for clause in clauses(s(v, "text")) {
        let (sp, t) = named_line(clause);
        let Some((from, rest)) = t.split_once(['把', '将']) else {
            continue;
        };
        let Some(action) = pattern!(r"(?:发送给|发给|送给|交给|转给)").find(rest) else {
            continue;
        };
        let receiver = stem(&rest[action.end()..]);
        let obj = rest[..action.start()].trim_end_matches('已');
        let mut sender = from
            .trim_end_matches("已经")
            .trim_end_matches("计划")
            .trim_end_matches("打算")
            .trim_end_matches("拟")
            .trim_end_matches("没有")
            .trim_end_matches('已')
            .trim();
        if sender == "我" {
            sender = if !sp.is_empty() { sp } else { actor(v) }
        }
        if !id_ok(sender) || !id_ok(receiver) || obj != object || sender == "unknown" {
            continue;
        }
        let mut result = if receiver != to {
            insufficient("recipient_mismatch")
        } else if has(from, &["没", "未", "不"]) || negative(t) {
            insufficient("negated")
        } else {
            candidate(t, sender)
        };
        result["sender"] = json!(sender);
        result["recipient"] = json!(receiver);
        result["object"] = json!(obj);
        if result["grade"] == "direct" {
            result["state"] = json!("executed")
        }
        return result;
    }
    insufficient("missing_transfer")
}
fn numeric(q: &str, body: &str) -> V {
    let (term, kind, subject) = if q.contains("端口") {
        ("端口", "port", stem(q.split("端口").next().unwrap_or("")))
    } else if has(q, &["哪年", "什么时间", "什么时候", "几月", "何时"]) {
        let Some(verb) = [
            "开业", "停业", "关闭", "启用", "上线", "发布", "开通", "开幕", "结束", "召开", "执行",
            "验收",
        ]
        .into_iter()
        .find(|w| q.contains(w)) else {
            return grade("context", "open_question");
        };
        let end = ["哪年", "什么时间", "什么时候", "几月", "何时"]
            .iter()
            .filter_map(|w| q.find(w))
            .min()
            .unwrap_or(0);
        (verb, "time", stem(&q[..end]))
    } else if has(q, &["价格", "票价", "多少钱"]) {
        let end = ["试点", "试用", "正式", "内测", "价格", "票价", "多少钱"]
            .iter()
            .filter_map(|w| q.find(w))
            .min()
            .unwrap_or(0);
        ("价", "price", stem(&q[..end]))
    } else {
        return grade("context", "open_question");
    };
    if !subject.is_empty() && !body.contains(subject) {
        return insufficient("entity_mismatch");
    }
    let phase = ["试点", "正式", "试用", "内测", "公测", "测试", "生产"]
        .into_iter()
        .find(|x| q.contains(x));
    let mut matches = vec![];
    for clause in clauses(body) {
        if !clause.contains(term) || phase.is_some_and(|p| !clause.contains(p)) {
            continue;
        }
        if !subject.is_empty()
            && !clause.contains(subject)
            && !phase.is_some_and(|p| clause.starts_with(p))
        {
            continue;
        }
        if conditional(clause) || negative(clause) {
            continue;
        }
        let value = match kind {
            "time" => pattern!(
                r"(?:[12][0-9]{3}年(?:[0-9]{1,2}月(?:[0-9]{1,2}日)?)?|[0-9]{1,2}月[0-9]{1,2}日)"
            )
            .find(clause)
            .map(|m| m.as_str()),
            "port" => pattern!(r"端口(?:号)?(?:设置|改|调整)?[ 为是:=：]*([0-9]{1,5})(?:[^0-9]|$)")
                .captures(clause)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str())
                .filter(|t| t.parse::<u16>().is_ok_and(|n| n > 0)),
            _ => pattern!(r"[0-9]+(?:\.[0-9]+)?[ ]*元")
                .find(clause)
                .map(|m| m.as_str()),
        };
        if let Some(value) = value {
            let mut r = candidate(clause, value);
            r["subject"] = json!(subject);
            r["event"] = json!(term);
            r["phase"] = json!(phase);
            matches.push(r)
        }
    }
    if matches.len() == 1 {
        matches.pop().unwrap()
    } else {
        insufficient("missing_or_ambiguous_value")
    }
}
fn classify(q: &str, v: &V) -> V {
    let text = s(v, "text");
    if conditions::invalid(v)
        || text.trim().is_empty()
        || yes(v, "truncated")
        || yes(v, "partial")
        || matches!(s(v, "deliveryMode"), "hintOnly" | "hint_only")
    {
        return insufficient("unavailable");
    }
    if q.trim().is_empty() {
        return grade("context", "no_question");
    }
    if hearsay(text)
        || yes(v, "reported")
        || yes(v, "simulated")
        || yes(&v["fence_attribution"], "detected")
    {
        return if has(q, &["我喜欢", "我同意", "我批准", "我决定", "我选", "我说"])
        {
            insufficient("indirect_speech")
        } else {
            grade("qualified", "indirect_speech")
        };
    }
    if let Some((subject, rest)) = q.split_once("喜欢") {
        if has(rest, &["什么", "哪", "谁", "吗", "？", "?"]) {
            return preference(v, stem(subject));
        }
    }
    if q.contains("谁")
        && has(q, &["发给", "发送给", "送给", "转给", "交给"])
        && has(q, &["把", "将"])
    {
        return transfer(v, q);
    }
    if (q.contains('我') || q.contains("本人")) && text.contains('我') && !human(v) {
        return insufficient("wrong_speaker");
    }
    numeric(q, text)
}
pub(super) fn assess(q: &str, v: &V, aud: &str) -> V {
    let mut result = classify(q, v);
    result["origin"] = json!(delivery::origin_for(v, aud));
    result["role"] = json!(role(v));
    result["reporter"] = json!(actor(v));
    result["reported"] = json!(hearsay(s(v, "text")) || yes(v, "reported"));
    result["changesState"] = json!(false);
    result
}
pub(super) fn attribute(a: &V) -> Result<V> {
    let v = &a["record"];
    let aud = s(a, "audience");
    if !yes(a, "authorized")
        || !id_ok(s(v, "ptr"))
        || !id_ok(aud)
        || conditions::invalid(v)
        || !matches!(s(v, "deliveryMode"), "" | "full")
        || (!matches!(aud, "private" | "owner" | "self")
            && (!matches!(s(v, "scope"), "public" | "shared_non_sensitive")
                || matches!(s(v, "audience"), "private" | "owner" | "self")))
    {
        return Ok(insufficient("unavailable"));
    }
    Ok(assess(s(a, "query"), v, aud))
}

// Bind one actual reply to one immutable, previously visible list.
// The quote is a host receipt. Never source it from the user's reply prose.
fn ordinal(text: &str) -> Option<usize> {
    match text
        .trim()
        .trim_end_matches(['。', '！', '!', '吧', '啦'])
        .trim_start_matches('就')
        .trim_start_matches('选')
        .strip_prefix('第')?
        .trim_end_matches(['个', '项', '种', '条'])
    {
        "一" => Some(1),
        "二" | "两" => Some(2),
        "三" => Some(3),
        "四" => Some(4),
        "五" => Some(5),
        "六" => Some(6),
        "七" => Some(7),
        "八" => Some(8),
        "九" => Some(9),
        "十" => Some(10),
        n => n.parse().ok().filter(|n| (1..=64).contains(n)),
    }
}
fn options(t: &str) -> Option<Vec<&str>> {
    let mut seen = BTreeSet::new();
    let mut list = vec![];
    for line in t.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Some(c) = pattern!(r"^([1-9][0-9]?)[.、)）:：]\s*(.+)$").captures(line) else {
            if list.is_empty() {
                continue;
            } else {
                return None;
            }
        };
        let n = c.get(1)?.as_str().parse::<usize>().ok()?;
        let text = c.get(2)?.as_str().trim();
        if n != list.len() + 1
            || n > 64
            || !seen.insert(text)
            || text.is_empty()
            || units(text) > 512
        {
            return None;
        }
        list.push(text)
    }
    (list.len() >= 2).then_some(list)
}
pub(super) fn choice(a: &V) -> Result<V> {
    let no = |reason: &str| Ok(json!({"bound":false,"reason":reason,"changesState":false}));
    let r = &a["reply"];
    let Some(n) = ordinal(s(r, "text")) else {
        return no("no_ordinal");
    };
    let quoted = &r["visible"];
    let sid = s(a, "sessionId");
    let audience = s(a, "audience");
    if !yes(a, "authorized")
        || !human(r)
        || !yes(r, "verified")
        || !yes(quoted, "verified")
        || conditions::invalid(r)
        || !matches!(audience, "private" | "owner" | "self")
        || !id_ok(sid)
        || !id_ok(s(quoted, "revision"))
        || s(r, "sessionId") != sid
        || s(r, "audience") != audience
        || !id_ok(s(r, "replyTo"))
        || !id_ok(s(r, "ptr"))
        || s(r, "replyTo") != s(quoted, "ptr")
        || !id_ok(s(r, "revision"))
    {
        return no("unverified_reply");
    }
    let candidates: Vec<_> = list(a, "lists", 128)?
        .iter()
        .filter(|v| s(v, "ptr") == s(r, "replyTo"))
        .collect();
    if candidates.len() != 1 {
        return no("ambiguous_or_missing_list");
    }
    let f = candidates[0];
    if !yes(f, "verified")
        || conditions::invalid(f)
        || !matches!(s(r, "deliveryMode"), "" | "full")
        || !matches!(s(quoted, "deliveryMode"), "" | "full")
        || conditions::invalid(quoted)
        || role(f) != "assistant"
        || s(f, "sessionId") != sid
        || s(f, "audience") != audience
        || !matches!(s(f, "deliveryMode"), "" | "full")
        || !matches!((f["seq"].as_u64(),r["seq"].as_u64()),(Some(i),Some(j)) if i>0 && i<j)
        || s(f, "revision") != s(quoted, "revision")
        || s(f, "text") != s(quoted, "text")
        || s(f, "text").is_empty()
        || yes(f, "truncated")
        || yes(quoted, "truncated")
    {
        return no("changed_or_inaccessible_list");
    }
    let Some(opts) = options(s(f, "text")) else {
        return no("ambiguous_options");
    };
    let Some(item) = opts.get(n - 1) else {
        return no("no_such_option");
    };
    let origin = delivery::origin_for(f, audience);
    let reply = delivery::origin_for(r, audience);
    Ok(
        json!({"bound":true,"stage":"selected","ordinal":n,"item":item,"ptr":s(f,"ptr"),"actor":actor(r),
        "listOrigin":origin,"replyOrigin":reply,"changesState":false,
        "selection":fingerprint(&json!([origin,reply,n,item]))}),
    )
}

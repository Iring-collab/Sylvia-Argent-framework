//! A checkpoint carries references into the existing append-only frame store.
//! The compacted prose is never an origin. No operation grants a permission.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
const MAX_ROOTS: usize = 2048;

pub(super) fn conditional(t: &str) -> bool {
    // A high-recall cue only chooses the lossless path. It cannot prove
    // approval or cancellation. Missing/truncated sources never prove either.
    let low = t.to_ascii_lowercase();
    [
        "准许",
        "同意",
        "准了",
        "获批",
        "放行",
        "审批",
        "明确授权",
        "授权",
        "批准",
        "许可",
        "允许",
        "可以",
        "准予",
        "禁止",
        "不得",
        "不能",
        "不许",
        "不准",
        "不要",
        "不再",
        "别再",
        "撤销",
        "撤回",
        "撤权",
        "收回",
        "取消",
        "不允许",
        "须经",
        "必须先",
        "仅供",
        "仅在",
        "仅限",
        "只限",
        "只能",
        "除非",
        "若要",
        "前提",
        "条件是",
        "例外",
        "有效期",
        "失效",
        "到期",
        "截止",
        "截至日期",
        "按第二",
        "就第",
        "选第",
        "公开发布",
        "上线",
        "准入",
        "approve",
        "permission",
        "permitted",
        "allow",
        "authorized",
        "authorised",
        "unless",
        "only if",
        "except ",
        "prohibit",
        "revoke",
        "cancel",
        "withdraw",
        "forbid",
        "do not ",
        "don't ",
        "must not",
        "may not",
        "until ",
    ]
    .iter()
    .any(|w| low.contains(w))
}
fn private(aud: &str) -> bool {
    matches!(aud, "private" | "owner" | "self")
}
pub(super) fn invalid(v: &V) -> bool {
    [
        "revoked",
        "redacted",
        "anchor_redacted",
        "identity_doubt",
        "expired",
        "cascadeSuperseded",
        "retracted",
        "withdrawn",
    ]
    .iter()
    .any(|k| yes(v, k))
        || [
            "allowed",
            "authorized",
            "current",
            "verified",
            "source_verified",
        ]
        .iter()
        .any(|k| v[*k] == false)
        || ["lifecycleStatus", "status"].iter().any(|k| {
            matches!(
                s(v, k),
                "expired"
                    | "superseded"
                    | "cascade_superseded"
                    | "revoked"
                    | "withdrawn"
                    | "deleted"
                    | "retracted"
                    | "redacted"
                    | "unverified"
            )
        })
        || matches!(s(v, "deliveryMode"), "none" | "deny")
        || matches!(s(v, "delivery_mode"), "none" | "deny")
}
fn readable(f: &V, aud: &str, sid: &str) -> bool {
    if invalid(f) || yes(f, "fence") || s(f, "text").contains("[REDACTED_ANCHOR_TURN]") {
        return false;
    }
    let from = s(f, "sessionId");
    if !from.is_empty() && from != sid {
        return false;
    }
    let origin = s(f, "audience");
    let scope = s(f, "scope");
    if private(aud) {
        return origin.is_empty()
            || origin == "personal"
            || origin == aud
            || private(origin)
            || origin == "public";
    }
    matches!(aud, "public" | "group" | "shared")
        && !matches!(scope, "private" | "owner" | "personal" | "self")
        && (origin == "public" || (origin == aud && !from.is_empty()))
}
fn body_allowed(f: &V) -> bool {
    !yes(f, "truncated")
        && !yes(f, "oversized")
        && !yes(f, "isDigest")
        && !matches!(
            s(f, "kind"),
            "summary" | "digest" | "native-checkpoint" | "dejavu-continuity"
        )
        && ["deliveryMode", "delivery_mode"]
            .iter()
            .all(|k| matches!(s(f, k), "" | "full"))
}
pub(super) fn quote(a: &V) -> Result<V> {
    let f = &a["original"];
    if !yes(a, "authorized") || !readable(f, s(a, "audience"), s(a, "sessionId")) {
        return Ok(json!({"mode":"none"}));
    }
    let raw = s(f, "text");
    let proposed = s(a, "proposed");
    let budget = a["cap"].as_u64().ok_or("budget")?.min(65536) as usize;
    let assessment = attribution::assess(s(a, "query"), f, s(a, "audience"));
    let grade = s(&assessment, "grade");
    if grade == "insufficient" {
        return Ok(json!({"mode":"hintOnly","reason":"insufficient"}));
    }
    let guarded = conditional(raw) || conditional(proposed) || grade == "qualified";
    // The original, including author, revision and scope, comes from the
    // already authorized resolver, never from the proposed excerpt.
    if body_allowed(f) && !raw.trim().is_empty() {
        if units(raw) <= budget {
            return Ok(json!({"mode":"full","text":raw,"grade":grade,"partial":false}));
        }
        if !guarded
            && !proposed.trim().is_empty()
            && units(proposed) <= budget
            && raw.starts_with(proposed.trim_end_matches('…'))
        {
            return Ok(json!({"mode":"full","text":proposed,"grade":grade,"partial":true}));
        }
    }
    Ok(json!({"mode":"hintOnly","reason":if guarded{"conditions"}else{"source_or_budget"}}))
}
fn key(sid: &str, aud: &str, text: &str, roots: &V, inquiries: &V) -> String {
    fingerprint(&json!(["checkpoint/1", sid, aud, text, roots, inquiries]))
}
fn valid(e: &V, sid: &str, aud: &str, text: &str) -> bool {
    e["v"] == 1
        && e["roots"].is_array()
        && s(e, "binding") == key(sid, aud, text, &e["roots"], &e["inquiries"])
}
fn origin(f: &V, sid: &str) -> Option<(u64, String)> {
    let seq = f["seq"].as_u64()?;
    if seq == 0
        || seq > 9_007_199_254_740_991
        || !matches!(s(f, "role"), "user" | "assistant")
        || matches!(
            s(f, "kind"),
            "summary" | "native-checkpoint" | "dejavu-continuity" | "digest"
        )
        || f["evidence"].is_object()
        || !f["text"].is_string()
    {
        return None;
    }
    let digest = fingerprint(&json!([
        "origin/1",
        sid,
        seq,
        f["role"],
        f["actor"],
        f["revision"],
        f["audience"],
        f["scope"],
        f["text"],
        f["oversized"]
    ]));
    Some((seq, digest))
}
fn legacy(text: &str) -> String {
    // Unbound old summaries and cross-room snippets can give context only.
    text.lines()
        .filter(|l| !conditional(l))
        .collect::<Vec<_>>()
        .join("\n")
}
fn ctx(a: &V) -> Result<(&str, &str)> {
    let (sid, aud) = (s(a, "sessionId"), s(a, "audience"));
    if !id_ok(sid) || !id_ok(aud) {
        return Err("scope");
    }
    Ok((sid, aud))
}
pub(super) fn checkpoint(a: &V) -> Result<V> {
    let (sid, aud) = ctx(a)?;
    let mut inquiries = V::Null;
    let mut roots = BTreeMap::<u64, String>::new();
    let mut replace = vec![];
    let mut conflict = BTreeSet::new();
    let mut add = |seq: u64, d: &str| {
        if let Some(prior) = roots.insert(seq, d.into()) {
            if prior != d {
                conflict.insert(seq);
            }
        }
    };
    for (slot, f) in list(a, "frames", 8192)?.iter().enumerate() {
        let text = s(f, "text");
        let e = &f["evidence"];
        if !readable(f, aud, sid) {
            replace.push(json!({"slot":slot,"text":""}));
        } else if s(f, "role") == "summary" || s(f, "kind") == "dejavu-continuity" {
            let keep = if valid(e, sid, aud, text) {
                if !e["inquiries"].is_null() {
                    if !inquiries.is_null() && inquiries != e["inquiries"] {
                        return Err("multiple_inquiry_windows");
                    }
                    inquiries = e["inquiries"].clone();
                }
                for r in list(e, "roots", MAX_ROOTS)? {
                    if let Some(seq) = r["seq"].as_u64() {
                        add(seq, s(r, "digest"))
                    }
                }
                text.to_string()
            } else if e.is_null() {
                legacy(text)
            } else {
                String::new()
            };
            replace.push(json!({"slot":slot,"text":keep}));
        } else if conditional(text) || !body_allowed(f) {
            if let Some((seq, d)) = origin(f, sid) {
                add(seq, &d)
            }
            replace.push(json!({"slot":slot,"text":""}));
        }
    }
    let roots: Vec<_> = roots
        .into_iter()
        .filter(|(seq, _)| !conflict.contains(seq))
        .map(|(seq, d)| json!({"seq":seq,"digest":d}))
        .collect();
    if roots.len() > MAX_ROOTS {
        return Err("checkpoint_capacity");
    }
    Ok(json!({"roots":roots,"replace":replace,"isolated":conflict.len(),"inquiries":inquiries}))
}
pub(super) fn seal(a: &V) -> Result<V> {
    let (sid, aud) = ctx(a)?;
    list(a, "roots", MAX_ROOTS)?;
    // Remove unsupported proposals before the checkpoint is committed.
    let text = legacy(s(a, "text"));
    let roots = &a["roots"];
    let iq = &a["inquiries"];
    if !iq.is_null() {
        inquiries::validate(iq, aud)?;
    }
    Ok(
        json!({"text":text,"evidence":{"v":1,"binding":key(sid,aud,&text,roots,iq),"roots":roots,"inquiries":iq}}),
    )
}
pub(super) fn restore(a: &V) -> Result<V> {
    let (sid, aud) = ctx(a)?;
    let text = s(a, "text");
    let e = &a["evidence"];
    if !valid(e, sid, aud, text) {
        return Ok(
            json!({"text":if e.is_null() && yes(a,"allowLegacy"){legacy(text)}else{String::new()},
            "verified":false,"receipts":[]}),
        );
    }
    let mut by_seq = BTreeMap::new();
    let mut conflict = BTreeSet::new();
    for f in list(a, "originals", 8192)? {
        if let Some(seq) = f["seq"].as_u64() {
            if by_seq.insert(seq, f).is_some() {
                conflict.insert(seq);
            }
        }
    }
    let mut left = a["cap"].as_u64().unwrap_or(1000).min(65536) as usize;
    let mut out = String::from(text);
    let mut receipts = vec![];
    // Newest first, one complete statement or one permitted locator at a time.
    for r in list(e, "roots", MAX_ROOTS)?.iter().rev() {
        let Some(seq) = r["seq"].as_u64() else {
            continue;
        };
        let Some(f) = by_seq.get(&seq) else { continue };
        if conflict.contains(&seq) || !readable(f, aud, sid) {
            continue;
        }
        let Some((_, d)) = origin(f, sid) else {
            continue;
        };
        if d != s(r, "digest") {
            continue;
        }
        let ptr = format!("v4log:{sid}#seq={seq}");
        let speaker = if s(f, "role") == "user" {
            "用户"
        } else {
            "助手"
        };
        let who = if id_ok(s(f, "actor")) {
            s(f, "actor")
        } else {
            ""
        };
        let line = format!(
            "\n[原件引用，须按现行条件核对 · {speaker} {who} · {ptr}] {}",
            s(f, "text")
        );
        let (line, mode) = if body_allowed(f) && !s(f, "text").is_empty() && units(&line) <= left {
            (line, "full")
        } else {
            (format!("\n[仅位置 · {ptr}]"), "hintOnly")
        };
        if units(&line) > left {
            continue;
        }
        left -= units(&line);
        out.push_str(&line);
        receipts.push(json!({"seq":seq,"mode":mode,"digest":d}));
    }
    Ok(json!({"verified":true,"text":out,"receipts":receipts}))
}

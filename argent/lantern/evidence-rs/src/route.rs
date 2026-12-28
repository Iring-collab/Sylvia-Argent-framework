//! Intersect the source decision with the per-item decision, including hop 2.
//! The existing ranker and A/B/C thresholds remain authoritative.
use super::*;
use std::collections::BTreeSet;

#[derive(Copy, Clone, Eq, Ord, PartialOrd, PartialEq)]
enum Mode {
    None,
    Hint,
    Full,
}
fn limit(v: &V) -> Mode {
    match v.as_str() {
        Some("full") => Mode::Full,
        Some("hintOnly" | "hint_only") => Mode::Hint,
        _ => Mode::None,
    }
}
fn channels(v: &V) -> Vec<String> {
    let mut all = BTreeSet::new();
    for k in [
        "channels",
        "rrf_channels",
        "rrfChannels",
        "retrieved_by",
        "retrievedBy",
    ] {
        let Some(raw) = v.get(k) else { continue };
        for item in raw
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(raw))
        {
            if let Some(ch) = item.as_str() {
                let x = ch.trim().to_ascii_lowercase();
                if !x.is_empty()
                    && x.len() <= 48
                    && x.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
                {
                    all.insert(x);
                }
            }
        }
    }
    all.into_iter().collect()
}
fn mode(v: &V, mut m: Mode, private: bool, history: bool) -> Mode {
    for field in ["deliveryMode", "delivery_mode"] {
        if let Some(x) = v.get(field) {
            m = m.min(limit(x));
        }
    }
    if let Some(flags) = v.get("sourceLimits") {
        let Some(limits) = flags.as_array() else {
            return Mode::None;
        };
        for x in limits {
            m = m.min(limit(x));
        }
    }
    let state = s(v, "lifecycleStatus");
    if !id_ok(s(v, "ptr"))
        || !v.is_object()
        || v["authorized"] == false
        || v["allowed"] == false
        || yes(v, "revoked")
        || yes(v, "redacted")
        || matches!(state, "deleted" | "revoked" | "retracted" | "withdrawn")
    {
        return Mode::None;
    }
    if yes(v, "expired")
        || v["verified"] == false
        || v["source_verified"] == false
        || matches!(
            s(v, "status"),
            "revoked" | "expired" | "deleted" | "withdrawn" | "retracted" | "archived" | "redacted"
        )
    {
        return Mode::None;
    }
    if yes(v, "truncated")
        || yes(v, "snippet_truncated")
        || yes(v, "partial")
        || ((v["isDigest"] == true
            || matches!(s(v, "kind"), "summary" | "digest" | "native-checkpoint"))
            && conditions::conditional(s(v, "text")))
    {
        m = m.min(Mode::Hint);
    }
    // Internal recall permission does not authorize an outward snippet.
    if !private
        && (!matches!(s(v, "scope"), "shared_non_sensitive" | "public")
            || matches!(s(v, "audience"), "private" | "owner" | "self"))
    {
        return Mode::None;
    }
    if (matches!(s(v, "status"), "superseded" | "cascade_superseded")
        || matches!(state, "superseded" | "cascade_superseded")
        || yes(v, "cascadeSuperseded")
        || v["current"] == false)
        && (!history || warning(v).is_empty())
    {
        return Mode::None;
    }
    m
}
fn warning(v: &V) -> &str {
    for f in ["counterfactualWarning", "supersededWarning"] {
        let t = s(v, f).trim();
        if !t.is_empty() {
            return t;
        }
    }
    ""
}
pub(super) fn gate(a: &V) -> Result<V> {
    let mut out = vec![];
    let parent = limit(&a["mode"]);
    for (i, row) in list(a, "items", 512)?.iter().enumerate() {
        let m = mode(row, parent, yes(a, "private"), yes(a, "history"));
        if m == Mode::None {
            continue;
        }
        out.push(
            json!({"slot":i,"deliveryMode":if m==Mode::Full{"full"}else{"hintOnly"},
            "channels":channels(row)}),
        );
    }
    Ok(V::Array(out))
}
pub(super) fn pack(a: &V) -> Result<V> {
    let cap = a["cap"].as_u64().ok_or("budget")?.min(65536) as usize;
    let header = if yes(a, "deep") {
        "===== LANTERN 深度联想记忆（快慢双档 · Deep） ====="
    } else {
        "===== LANTERN 记忆神经总线（静默感知 · Fast） ====="
    };
    let mut block = String::from(header);
    let mut used = units(header);
    let mut entries = vec![];
    let mut decisions = vec![];
    for (i, v) in list(a, "items", 512)?.iter().enumerate() {
        let m = mode(v, Mode::Full, yes(a, "private"), yes(a, "history"));
        if m == Mode::None {
            continue;
        }
        let ptr = s(v, "ptr");
        let n = entries.len() + 1;
        let body = s(v, "text");
        let kind = s(v, "kind");
        let kind = if id_ok(kind) && kind.len() <= 60 {
            kind
        } else {
            "memory"
        };
        let warn = warning(v);
        let status = if warn.is_empty() {
            String::new()
        } else {
            format!(" {warn}")
        };
        let mut line = String::new();
        let mut reason = if m == Mode::Hint {
            "policy"
        } else {
            "missing_text"
        };
        let historical = matches!(s(v, "status"), "superseded" | "cascade_superseded")
            || matches!(s(v, "lifecycleStatus"), "superseded" | "cascade_superseded")
            || yes(v, "cascadeSuperseded")
            || v["current"] == false;
        let basis = if m == Mode::Full && historical && yes(a, "history") && !warn.is_empty() {
            json!({"grade":"qualified","reason":"historical"})
        } else if m == Mode::Full {
            attribution::assess(s(a, "query"), v, s(a, "audience"))
        } else {
            V::Null
        };
        let grade = s(&basis, "grade");
        let label = match grade {
            "qualified" => match s(&basis, "reason") {
                "historical" => "[历史记录，勿作现值] ",
                "planned" => "[仅为计划，不能据此断言已执行] ",
                "proposed" => "[仅为提议] ",
                "approval_only" => "[仅有批准记录] ",
                _ => "[转述，须核对说话人] ",
            },
            _ => "",
        };
        if grade == "insufficient" {
            reason = "insufficient"
        } else if m == Mode::Full && !body.trim().is_empty() && body != ptr {
            let raw = format!("{n}. [{kind}] {label}{body} (门牌: {ptr}){status}");
            if used + 1 + units(&raw) <= cap {
                line = raw;
                reason = "full"
            } else {
                reason = "budget";
            }
        }
        if line.is_empty() {
            // Location-only rows are projected, never cloned. Discard the
            // untrusted label, snippet, adjacent bodies and warning details.
            let old = if warn.is_empty() {
                ""
            } else {
                " 历史版本，勿作现值"
            };
            line = format!("{n}. [仅位置{old}] (门牌: {ptr})");
        }
        let size = units(&line);
        if used + 1 + size > cap {
            decisions.push(json!({"slot":i,"delivery":"none","reason":"no_pointer_space"}));
            continue;
        }
        let delivery = if reason == "full" { "full" } else { "hintOnly" };
        let start = used + 1;
        used = start + size;
        block.push('\n');
        block.push_str(&line);
        entries.push(
            json!({"slot":i,"deliveryMode":delivery,"start":start,"end":used,
            "grade":if delivery=="full"{grade}else{"position"}}),
        );
        decisions.push(json!({"slot":i,"delivery":delivery,"reason":reason}));
    }
    if entries.is_empty() {
        block.clear()
    }
    Ok(json!({"block":block,"entries":entries,"decisions":decisions}))
}

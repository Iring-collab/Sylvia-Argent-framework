//! Receipts describe what survived the final request. Never store the excerpt.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn origin_for(v: &V, aud: &str) -> String {
    let first = |fields: &[&str]| fields.iter().map(|f| s(v, f)).find(|x| !x.is_empty());
    let source = first(&["source", "kind", "layer"]).unwrap_or("L1");
    let rev = first(&["revision", "source_sha256", "fingerprint"])
        .map(|x| fingerprint(&json!(x)))
        .unwrap_or_else(|| fingerprint(&json!(s(v, "text"))));
    fingerprint(&json!([source, aud, s(v, "ptr"), rev]))
}

pub(super) fn plan(a: &V) -> Result<V> {
    let section = s(a, "section");
    let audience = s(a, "audience");
    if !id_ok(audience) || !matches!(section, "lantern-l0-reflex" | "argent-memory-recall") {
        return Err("scope");
    }
    let mut rows = vec![];
    for (i, x) in list(a, "items", 128)?.iter().enumerate() {
        let line = s(x, "line");
        let (source, ptr) = (s(x, "source"), s(x, "ptr"));
        if !id_ok(source)
            || !id_ok(ptr)
            || line.is_empty()
            || !line.contains(ptr)
            || units(line) > 65536
        {
            return Err("item");
        }
        let content = s(x, "excerpt");
        let kind = match s(x, "mode") {
            "hintOnly" => "position",
            "full" if !content.is_empty() && line.contains(content) => {
                if yes(x, "partial") {
                    "fragment"
                } else {
                    "body"
                }
            }
            _ => return Err("unrendered_item"),
        };

        let start = x["start"].as_u64().unwrap_or(0);
        let end = start
            .checked_add(if kind == "position" {
                0
            } else {
                units(content) as u64
            })
            .ok_or("offset")?;
        let origin = origin_for(
            &json!({"source":source,"ptr":ptr,"revision":x["revision"],"text":content}),
            audience,
        );
        let key = fingerprint(&json!([origin, start, end, kind]));
        let lines: Vec<_> = line.lines().map(|t| fingerprint(&json!(t))).collect();
        if lines.is_empty() || lines.len() > 1024 {
            return Err("line_limit");
        }
        rows.push(
            json!({"index":i,"origin":origin,"key":key,"ptrKey":fingerprint(&json!(ptr)),
            "kind":kind,"readback":yes(x,"readback"),"span":[start,end],"lines":lines}),
        );
    }
    Ok(json!({"section":section,"audience":audience,"entries":rows}))
}

// runtime-tail.mjs records UTF-16 lengths, not offsets. Split backwards to
// prevent the same quote in a side note from satisfying the memory receipt.
fn section_text(tail: &V, wanted: &str) -> Option<String> {
    let text = s(tail, "text");
    let sections = tail["sections"].as_array()?;
    if !text.starts_with("<runtime_tail>\n") || sections.len() > 512 {
        return None;
    }
    let units: Vec<_> = text
        .strip_suffix("\n</runtime_tail>")?
        .encode_utf16()
        .collect();
    let mut cursor = units.len();
    let mut result = None;
    for x in sections.iter().rev() {
        let n = usize::try_from(x["chars"].as_u64()?).ok()?;
        let start = cursor.checked_sub(n)?;
        if s(x, "id") == wanted {
            if result.is_some() {
                return None;
            }
            result = Some(String::from_utf16(&units[start..cursor]).ok()?);
        }
        cursor = start.checked_sub(2)?;
        if units[cursor..start] != [10, 10] {
            return None;
        }
    }
    result
}

pub(super) fn confirm(a: &V) -> Result<V> {
    let plan = &a["plan"];
    let attempt = s(a, "attempt");
    if !id_ok(attempt) || s(plan, "audience").is_empty() || plan["audience"] != a["audience"] {
        return Err("attempt_scope");
    }
    let ok = yes(a, "success");
    let visible = if ok {
        section_text(&a["tail"], s(plan, "section"))
    } else {
        None
    };
    let digests: Vec<_> = visible
        .as_deref()
        .unwrap_or("")
        .lines()
        .map(|x| json!(fingerprint(&json!(x))))
        .collect();
    let mut taken = BTreeSet::new();
    let mut seen: BTreeSet<String> = list(a, "seen", 128)?
        .iter()
        .filter_map(|x| x.as_str().map(str::to_owned))
        .collect();
    let mut counts = BTreeMap::from([("body", 0), ("fragment", 0), ("position", 0)]);
    let mut receipts = vec![];
    for r in list(plan, "entries", 128)? {
        let lines = list(r, "lines", 1024)?;
        let key = s(r, "key");
        let kind = s(r, "kind");
        if lines.is_empty() || !id_ok(key) || !counts.contains_key(kind) {
            return Err("claim");
        }
        let found = digests.windows(lines.len()).enumerate().find_map(|(i, w)| {
            (w == lines && (i..i + lines.len()).all(|p| !taken.contains(&p))).then_some(i)
        });
        let status = if !ok {
            "failed"
        } else if visible.is_none() {
            "section_missing"
        } else if let Some(i) = found {
            taken.extend(i..i + lines.len());
            if seen.insert(key.to_owned()) {
                *counts.get_mut(kind).unwrap() += 1;
                "delivered"
            } else {
                "duplicate"
            }
        } else {
            "trimmed_or_rewritten"
        };
        receipts.push(json!({"entry":r["index"],"key":key,"origin":r["origin"],"span":r["span"],
          "attemptKey":fingerprint(&json!([attempt,key])),"kind":kind,"readback":r["readback"],"status":status}));
    }
    Ok(json!({"requestSucceeded":ok,"counts":counts,"receipts":receipts,"seen":seen}))
}

fn has(t: &str, words: &[&str]) -> bool {
    words.iter().any(|w| t.contains(w))
}
pub(super) fn feedback(a: &V) -> Result<V> {
    let reply = s(a, "reply").trim().to_lowercase();
    let proof = &a["ownerFeedback"];
    let mut results = vec![];
    let rows = list(a, "rows", 128)?;
    for row in rows {
        let ptr = s(row, "ptr");
        let k = s(row, "key");
        let tied = !k.is_empty()
            && s(proof, "key") == k
            && s(proof, "actor") == "user"
            && yes(proof, "verified");
        let mentioned = !ptr.is_empty() && reply.contains(&ptr.to_lowercase());
        let cited = mentioned && rows.iter().filter(|r| s(r, "ptr") == ptr).count() == 1;
        let related = !reply.is_empty()
            && (cited || (!mentioned && row["coverage"].as_f64().unwrap_or(0.) >= 0.28));
        let negated = has(
            &reply,
            &[
                "不对",
                "不能",
                "有误",
                "错误",
                "反驳",
                "撤回",
                "并非",
                "不采纳",
                "不同意",
                "不是",
                "否定",
                "不应",
                "不成立",
                "不支持",
                "无法确认",
                "incorrect",
                "wrong",
                "disagree",
                "do not",
                "not true",
            ],
        );
        let supported = has(
            &reply,
            &[
                "同意",
                "确认无误",
                "明确支持",
                "采纳",
                "赞同",
                "确实如此",
                "i agree",
                "confirmed",
            ],
        );
        let state = if !yes(row, "delivered") {
            "unknown"
        } else if related && negated || tied && s(proof, "stance") == "refute" {
            "refuted"
        } else if tied && s(proof, "stance") == "support" || cited && supported {
            "supported"
        } else if cited {
            "cited"
        } else if related {
            "mentioned"
        } else {
            "unknown"
        };
        // A model's own utterance never trains itself. Only an independent
        // user event explicitly bound to a delivered L0 body can add weight.
        let update = !matches!(s(row, "evidenceGrade"), "qualified" | "insufficient")
            && state == "supported"
            && tied
            && s(proof, "stance") == "support"
            && s(row, "layer") == "L0"
            && s(row, "kind") == "body"
            && id_ok(s(proof, "event"));
        results.push(json!({"stance":state,"reinforce":update}));
    }
    Ok(V::Array(results))
}

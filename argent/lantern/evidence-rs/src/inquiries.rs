//! A bounded projection of explicit VOLITION questions. The host retains the
//! ledger, ACL, original documents, decision policy, transport and write lock.
use super::*;
use std::collections::{BTreeMap as Map, BTreeSet as Set};

const PAGE: usize = 128;
const MAX: usize = 8 * PAGE;
const MAX_ENCODED: usize = 1024 * 1024;
const REASONS: &[&str] = &[
    "unanswered",
    "missing_source",
    "missing_result",
    "needs_confirmation",
    "dependency",
    "changed",
];
const NEEDS: &[&str] = &[
    "original",
    "author",
    "permission",
    "version",
    "result",
    "receipt",
    "condition",
    "confirmation",
    "dependency",
    "test",
];
const TRIGGERS: &[&str] = &["topic", "evidence", "topic_or_evidence", "manual"];
fn tagged(kind: &str, id: &str) -> String {
    fingerprint(&json!(["inquiry/1", kind, id]))
}
fn safe(refid: &str) -> bool {
    id_ok(refid)
        && refid.len() <= 192
        && refid
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_./:#=~@".contains(&c))
}
fn seq(v: &V) -> u64 {
    v["version"]
        .as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .unwrap_or(0)
}
fn array<'a>(a: &'a V, k: &str, n: usize) -> Result<&'a [V]> {
    if a[k].is_null() {
        Ok(&[])
    } else {
        list(a, k, n)
    }
}
fn public_id(v: &V) -> &str {
    s(&v["claim"], "id")
}
fn key(id: &str) -> String {
    tagged("id", id)
}
fn definition(item: &V) -> Result<V> {
    let id = s(item, "id");
    let reference = s(item, "ref");
    let reason = s(item, "reason");
    let recheck = s(item, "recheck");
    let needs = array(item, "needs", 12)?;
    let deps = array(item, "dependencies", 24)?;
    if !safe(id)
        || !safe(reference)
        || seq(item) == 0
        || !REASONS.contains(&reason)
        || !TRIGGERS.contains(&recheck)
        || needs.is_empty()
        || needs
            .iter()
            .any(|v| !NEEDS.contains(&v.as_str().unwrap_or("")))
        || deps
            .iter()
            .any(|v| !v.as_str().is_some_and(|dep| safe(dep) && dep != id))
    {
        return Err("inquiry_fields");
    }
    // Keys and enumerated codes only. Never copy title, body, answer, draft,
    // snippets, free-form comments, caller-controlled actions or instructions.
    let norm = |rows: &[V]| {
        rows.iter()
            .filter_map(V::as_str)
            .collect::<Set<_>>()
            .into_iter()
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    Ok(
        json!({"id":id,"ref":reference,"reason":reason,"recheck":recheck,
        "needs":norm(needs),"dependencies":norm(deps)}),
    )
}
fn check_scope(a: &V) -> Result<&str> {
    let aud = s(a, "audience");
    if !yes(a, "authorized") || !matches!(aud, "private" | "owner" | "self") {
        return Err("inquiry_scope");
    }
    Ok(aud)
}
fn permitted(v: &V, aud: &str) -> bool {
    yes(v, "authorized")
        && s(v, "audience") == aud
        && !conditions::invalid(v)
        && !yes(v, "privateBlocked")
        && !yes(v, "deleted")
}
fn unpack(m: &V, aud: &str) -> Result<Map<String, V>> {
    let mut rows = Map::new();
    if m.is_null() {
        return Ok(rows);
    }
    if m["v"] != 1
        || m.to_string().len() > MAX_ENCODED
        || s(m, "seal") != fingerprint(&json!(["inquiry/1", aud, m["pages"]]))
    {
        return Err("inquiry_manifest");
    }
    for page in list(m, "pages", MAX / PAGE)? {
        let page = page.as_array().ok_or("inquiry_page")?;
        if page.is_empty() || page.len() > PAGE {
            return Err("inquiry_page");
        }
        for row in page {
            let k = s(row, "key");
            if k.len() != 64
                || !k.bytes().all(|b| b.is_ascii_hexdigit())
                || seq(row) == 0
                || !matches!(s(row, "state"), "open" | "closed" | "revoked" | "conflict")
            {
                return Err("inquiry_record");
            }
            if matches!(s(row, "state"), "open" | "closed") {
                let mut d = row["claim"].clone();
                d["version"] = row["version"].clone();
                if definition(&d)? != row["claim"] || key(public_id(row)) != k {
                    return Err("inquiry_claim");
                }
            }
            if rows.insert(k.into(), row.clone()).is_some() {
                return Err("inquiry_duplicate");
            }
        }
    }
    Ok(rows)
}
pub(super) fn validate(m: &V, aud: &str) -> Result<()> {
    if !matches!(aud, "private" | "owner" | "self") {
        return Err("inquiry_scope");
    }
    unpack(m, aud).map(|_| ())
}
fn encode(rows: &Map<String, V>, aud: &str) -> Result<V> {
    if rows.len() > MAX {
        return Err("inquiry_capacity");
    }
    let values: Vec<_> = rows.values().collect();
    let pages = values.chunks(PAGE).collect::<Vec<_>>();
    let seal = fingerprint(&json!(["inquiry/1", aud, pages]));
    let m = json!({"v":1,"pages":pages,"seal":seal});
    let bytes = serde_json::to_vec(&m).map_err(|_| "inquiry_encoding")?;
    if bytes.len() > MAX_ENCODED {
        return Err("inquiry_capacity");
    }
    // Old and new writers cannot disagree about capacity. Reparse the very
    // bytes to be persisted before allowing the enclosing append.
    let copy: V = serde_json::from_slice(&bytes).map_err(|_| "inquiry_encoding")?;
    if unpack(&copy, aud)? != *rows {
        return Err("inquiry_roundtrip");
    }
    Ok(m)
}
pub(super) fn carry(a: &V) -> Result<V> {
    let aud = check_scope(a)?;
    let mut rows = unpack(&a["manifest"], aud)?;
    let mut fresh = Set::new();
    let mut changed = Set::new();
    let mut stale = 0;
    for q in array(a, "items", MAX * 2)? {
        let id = s(q, "id");
        let ver = seq(q);
        if !safe(id) || ver == 0 {
            return Err("inquiry_id");
        }
        let k = key(id);
        let old = rows.get(&k).cloned().unwrap_or(V::Null);
        let prior = seq(&old);
        if ver < prior {
            stale += 1;
            continue;
        }
        if !permitted(q, aud) || matches!(s(q, "state"), "revoked" | "withdrawn" | "deleted") {
            rows.insert(k.clone(), json!({"key":k,"version":ver,"state":"revoked"}));
            continue;
        }
        if s(&old, "state") == "revoked" && (ver <= prior || !yes(q, "regranted")) {
            stale += 1;
            continue;
        }
        let claim = definition(q)?;
        let desc = fingerprint(&json!([claim, q["sourceRevision"]]));
        fresh.insert(k.clone());
        if ver == prior {
            if desc != s(&old, "desc") || s(&old, "state") == "conflict" {
                rows.insert(k.clone(), json!({"key":k,"version":ver,"state":"conflict"}));
                continue;
            }
            if s(q, "state") == "closed" {
                if let Some(rec) = rows.get_mut(&k) {
                    rec["state"] = json!("closed")
                }
            }
            continue;
        }
        if prior > 0 {
            changed.insert(k.clone());
        }
        let state = if s(q, "state") == "closed" {
            "closed"
        } else {
            "open"
        };
        let same_ref = s(&old["claim"], "ref") == s(&claim, "ref");
        let mut next = json!({"key":k,"version":ver,"state":state,"claim":claim,"desc":desc});
        if same_ref {
            for field in ["seen", "sourceVersion", "sourceKey"] {
                if !old[field].is_null() {
                    next[field] = old[field].clone()
                }
            }
        }
        rows.insert(k, next);
    }
    if rows.len() > MAX {
        return Err("inquiry_capacity");
    }
    let mut sources = Map::<&str, Vec<&V>>::new();
    for src in array(a, "evidence", MAX * 2)? {
        if safe(s(src, "ref")) {
            sources.entry(s(src, "ref")).or_default().push(src)
        }
    }
    let mut usable = Set::new();
    let mut complete = Set::new();
    for (k, row) in &mut rows {
        if !matches!(s(row, "state"), "open" | "closed") {
            continue;
        }
        let Some(group) = sources.get(s(&row["claim"], "ref")) else {
            continue;
        };
        let newest = group.iter().map(|src| seq(src)).max().unwrap_or(0);
        let ver = row["sourceVersion"].as_u64().unwrap_or(0);
        let current: Vec<_> = group.iter().copied().filter(|v| seq(v) == newest).collect();
        if newest > 0 && newest < ver {
            stale += 1;
            continue;
        }
        if current.iter().any(|x| {
            yes(x, "revoked") || x["authorized"] == false || yes(x, "deleted") || yes(x, "redacted")
        }) {
            *row = json!({"key":k,"version":seq(row),"state":"revoked"});
            continue;
        }
        if newest == 0 || current.iter().any(|x| !permitted(x, aud)) {
            stale += 1;
            continue;
        }
        if current.iter().any(|x| {
            !yes(x, "verified")
                || !yes(x, "current")
                || !safe(s(x, "revision"))
                || !safe(s(x, "actor"))
        }) {
            continue;
        }
        let digests: Set<_> = current
            .iter()
            .map(|src| {
                fingerprint(&json!([
                    src["ref"],
                    src["actor"],
                    src["revision"],
                    src["version"],
                    src["origin"]
                ]))
            })
            .collect();
        let digest = digests.first().ok_or("inquiry_evidence")?;
        if digests.len() != 1 || (ver > 0 && ver == newest && s(row, "sourceKey") != digest) {
            row["sourceVersion"] = json!(newest);
            row["sourceKey"] = json!("conflict");
            continue;
        }
        if newest > ver {
            changed.insert(k.clone());
            if ver > 0 {
                row["state"] = json!("open")
            }
            row["sourceKey"] = json!(digest);
            row["sourceVersion"] = json!(newest);
        }
        usable.insert(k.clone());
        if current.iter().all(|src| {
            yes(src, "complete")
                && s(src, "grade") == "direct"
                && !yes(src, "reported")
                && !yes(src, "truncated")
                && !yes(src, "partial")
                && matches!(s(src, "deliveryMode"), "" | "full")
        }) {
            complete.insert(k.clone());
        }
    }

    let topics: Set<_> = array(a, "related", MAX)?
        .iter()
        .filter_map(V::as_str)
        .collect();
    let explicit: Set<_> = array(a, "review", MAX)?
        .iter()
        .filter_map(V::as_str)
        .collect();
    let mut receipts = Map::<&str, Vec<&V>>::new();
    for mark in array(a, "receipts", MAX * 2)? {
        if yes(mark, "verified") && safe(s(mark, "event")) && s(mark, "audience") == aud {
            receipts.entry(s(mark, "id")).or_default().push(mark);
        }
    }
    let satisfied = |rows: &Map<String, V>| {
        rows.iter()
            .filter(|(_, r)| s(r, "state") == "closed" && s(r, "sourceKey") != "conflict")
            .map(|(k, _)| k.clone())
            .collect::<Set<String>>()
    };
    let prior = satisfied(&rows);
    let clear = |row: &V, done: &Set<String>| {
        row["claim"]["dependencies"].as_array().is_some_and(|deps| {
            deps.iter()
                .all(|d| done.contains(&key(d.as_str().unwrap_or(""))))
        })
    };
    let token = |row: &V| {
        fingerprint(&json!([
            "review/1",
            aud,
            row["key"],
            row["version"],
            row["desc"],
            row["sourceKey"],
            row["sourceVersion"]
        ]))
    };
    let mut accepted = vec![];
    for (k, row) in &mut rows {
        if !fresh.contains(k) || !usable.contains(k) || s(row, "state") != "open" {
            continue;
        }
        let Some(marks) = receipts.get(public_id(row)) else {
            continue;
        };
        let ticket = token(row);
        for mark in marks {
            if s(mark, "token") != ticket {
                stale += 1;
                continue;
            }
            match s(mark, "kind") {
                "delivered" if yes(mark, "success") => row["seen"] = row["sourceKey"].clone(),
                "accepted"
                    if s(mark, "role") == "user" && complete.contains(k) && clear(row, &prior) =>
                {
                    row["state"] = json!("closed");
                    accepted.push(public_id(row).to_owned());
                    break;
                }
                _ => (),
            }
        }
    }
    let done = satisfied(&rows);
    let mut views = vec![];
    let mut active = 0;
    let mut conflict = 0;
    let mut retired = 0;
    for (k, row) in &rows {
        if s(row, "state") == "conflict" || s(row, "sourceKey") == "conflict" {
            conflict += 1;
            continue;
        }
        if s(row, "state") != "open" {
            retired += 1;
            continue;
        }
        active += 1;
        // A carried reference is insufficient for disclosure or closure.
        if !fresh.contains(k) {
            continue;
        }
        let claim = &row["claim"];
        let id = public_id(row);
        let recheck = s(claim, "recheck");
        let relevant = topics.contains(id);
        let reviewable = explicit.contains(id)
            || (relevant && matches!(recheck, "topic" | "topic_or_evidence"))
            || (changed.contains(k) && matches!(recheck, "evidence" | "topic_or_evidence"));
        let answerable = complete.contains(k) && clear(row, &done);
        let may_speak =
            reviewable && answerable && yes(a, "allowSpeak") && row["seen"] != row["sourceKey"];
        views.push(
            json!({"id":id,"version":row["version"],"ref":claim["ref"],"reason":claim["reason"],
            "needs":claim["needs"],"dependencies":claim["dependencies"],"recheck":recheck,
            "reviewable":reviewable,"answerable":answerable,"maySpeak":may_speak,
            "sourceRead":usable.contains(k),"changed":changed.contains(k),"token":token(row)}),
        );
    }
    let m = encode(&rows, aud)?;
    Ok(
        json!({"manifest":m,"views":views,"active":active,"retired":retired,"conflict":conflict,
        "accepted":accepted,"stale":stale,"sent":0}),
    )
}

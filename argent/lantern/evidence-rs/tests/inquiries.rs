use serde_json::{json, Value as V};
use argent_memory_evidence::run;

fn call(mut a: V) -> V {
    a["authorized"] = json!(true);
    a["audience"] = json!("private");
    run("inquiries", &a).unwrap()
}
fn item(i: usize, ver: usize) -> V {
    json!({"id":format!("q-{i}"),"version":ver,"ref":format!("events:source-{i}"),
        "reason":"missing_result","needs":["test","receipt"],"dependencies":[],
        "recheck":"topic_or_evidence","body":"PRIVATE ORIGINAL QUESTION",
        "authorized":true,"audience":"private","state":"open"})
}
fn evidence(i: usize, n: usize) -> V {
    json!({"ref":format!("events:source-{i}"),"version":n,"revision":format!("r-{n}"),"actor":"reviewer",
        "verified":true,"current":true,"authorized":true,"audience":"private","grade":"direct","complete":true,
        "text":"PRIVATE ORIGINAL ANSWER"})
}
fn receipt(t: &V, kind: &str) -> V {
    json!({"token":t,"kind":kind,"verified":true,"id":"q-0","audience":"private","event":"events:manual","role":"user","success":true})
}
#[test]
fn compress_ten_times_then_follow_source_only_with_fresh_permission() {
    let q = item(0, 3);
    let mut got = call(json!({"items":[q],"related":["q-0"]}));
    assert_eq!(got["views"][0]["reviewable"], true);
    assert_eq!(got["views"][0]["answerable"], false);
    let before = got["manifest"].clone();
    for _ in 0..10 {
        got = call(
            json!({"manifest":serde_json::from_str::<V>(&got["manifest"].to_string()).unwrap()}),
        );
        assert_eq!(got["manifest"], before);
        assert_eq!(got["views"], json!([]));
    }
    let fresh =
        call(json!({"manifest":before,"items":[q],"evidence":[evidence(0,1)],"related":["q-0"]}));
    let v = &fresh["views"][0];
    assert_eq!(v["ref"], "events:source-0");
    assert_eq!(v["reason"], "missing_result");
    assert_eq!(v["needs"], json!(["receipt", "test"]));
    assert_eq!(v["answerable"], true);
    assert_eq!(v["maySpeak"], false);
    assert!(!fresh.to_string().contains("PRIVATE ORIGINAL"));
    for aud in ["group", "doubt", "owner"] {
        assert!(run(
            "inquiries",
            &json!({"audience":aud,"authorized":true,"manifest":before})
        )
        .is_err())
    }
    let mut damaged = before.clone();
    damaged["pages"][0][0]["claim"]["id"] = json!("evil");
    assert!(run(
        "inquiries",
        &json!({"audience":"private","authorized":true,"manifest":damaged})
    )
    .is_err());
}
#[test]
fn stale_acceptance_cannot_close_new_work_and_a_new_source_reopens() {
    let q = item(0, 1);
    let src = evidence(0, 1);
    let ready = call(json!({"items":[q],"evidence":[src],"allowSpeak":true,"related":["q-0"]}));
    assert_eq!(ready["views"][0]["maySpeak"], true);
    let token = &ready["views"][0]["token"];
    let seen = call(
        json!({"manifest":ready["manifest"],"items":[q],"evidence":[src],"related":["q-0"],
        "allowSpeak":true,"receipts":[receipt(token,"delivered")]}),
    );
    assert_eq!(seen["views"][0]["maySpeak"], false);
    let next = call(
        json!({"manifest":seen["manifest"],"items":[item(0,2)],"evidence":[src],
        "allowSpeak":true,"receipts":[receipt(token,"accepted")]}),
    );
    assert_eq!(next["views"][0]["maySpeak"], false);
    assert_eq!(next["active"], 1);
    assert_eq!(next["stale"], 1);
    let accepted = call(
        json!({"manifest":seen["manifest"],"items":[q],"evidence":[src],
        "receipts":[receipt(token,"accepted")]}),
    );
    assert_eq!(accepted["accepted"], json!(["q-0"]));
    assert_eq!(accepted["active"], 0);
    let reopened = call(
        json!({"manifest":accepted["manifest"],"items":[q],"evidence":[evidence(0,2)],
        "allowSpeak":true,"receipts":[receipt(token,"accepted")]}),
    );
    assert_eq!(reopened["active"], 1);
    assert_eq!(reopened["views"][0]["changed"], true);
    assert_eq!(reopened["views"][0]["maySpeak"], true);
    assert_eq!(reopened["sent"], 0);
}
#[test]
fn one_conflict_or_revocation_never_drops_a_sibling() {
    let mut fork = item(1, 1);
    fork["needs"] = json!(["confirmation"]);
    let mut withdrawn = item(2, 1);
    withdrawn["revoked"] = json!(true);
    let got = call(json!({"items":[item(0,1),item(1,1),fork,withdrawn]}));
    assert_eq!(got["active"], 1);
    assert_eq!(got["conflict"], 1);
    assert_eq!(got["retired"], 1);
    assert_eq!(got["views"][0]["id"], "q-0");
    let stale = call(json!({"manifest":got["manifest"],"items":[item(1,1),item(2,1)]}));
    assert_eq!(stale["conflict"], 1);
    assert_eq!(stale["retired"], 1);
    assert!(!stale["manifest"].to_string().contains("source-2"));
    let fixed = call(json!({"manifest":stale["manifest"],"items":[item(1,2)]}));
    assert_eq!(fixed["active"], 2);
    let mut equiv = evidence(0, 2);
    equiv["actor"] = json!("other");
    let split =
        call(json!({"items":[item(0,1),item(4,1)],"evidence":[equiv,evidence(0,2),evidence(4,1)]}));
    assert_eq!(split["conflict"], 1);
    assert_eq!(split["active"], 1);
    assert_eq!(split["views"][0]["id"], "q-4");
}
#[test]
fn dependency_and_attribution_gates_are_separate_from_visibility() {
    let mut q = item(0, 1);
    q["dependencies"] = json!(["q-1"]);
    let mut src = evidence(0, 1);
    let a =
        call(json!({"items":[q,item(1,1)],"evidence":[src],"review":["q-0"],"allowSpeak":true}));
    let r = a["views"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "q-0")
        .unwrap();
    assert_eq!(r["reviewable"], true);
    assert_eq!(r["answerable"], false);
    assert_eq!(r["maySpeak"], false);
    let mut done = item(1, 1);
    done["state"] = json!("closed");
    src["grade"] = json!("qualified");
    let b = call(json!({"items":[q,done],"evidence":[src],"review":["q-0"],"allowSpeak":true}));
    assert_eq!(b["views"][0]["answerable"], false);
    src["grade"] = json!("direct");
    let c = call(json!({"items":[q,done],"evidence":[src],"review":["q-0"],"allowSpeak":true}));
    assert_eq!(c["views"][0]["answerable"], true);
}
#[test]
fn active_and_retired_roundtrip_across_page_boundaries_or_fail_before_commit() {
    for (active, retired) in [
        (0, 0),
        (127, 0),
        (127, 1),
        (127, 2),
        (128, 0),
        (128, 1),
        (129, 0),
        (129, 31),
        (1024, 0),
    ] {
        let items: Vec<_> = (0..active + retired)
            .map(|i| {
                let mut q = item(i, 1);
                if i >= active {
                    q["state"] = json!("closed")
                }
                q
            })
            .collect();
        let write = call(json!({"items":items}));
        let read = call(json!({"manifest":write["manifest"]}));
        assert_eq!(read["active"], active);
        assert_eq!(read["retired"], retired);
        assert_eq!(write["manifest"], read["manifest"]);
        assert!(read["manifest"]["pages"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p.as_array().unwrap().len() <= 128));
    }
    let items: Vec<_> = (0..1025).map(|i| item(i, 1)).collect();
    assert_eq!(
        run(
            "inquiries",
            &json!({"audience":"private","authorized":true,"items":items})
        )
        .unwrap_err(),
        "inquiry_capacity"
    );
}

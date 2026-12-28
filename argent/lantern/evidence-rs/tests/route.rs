use serde_json::{json, Value};
use argent_memory_evidence::run;
fn gate(mode: &str, row: Value, history: bool) -> Value {
    run(
        "route",
        &json!({"private":true,"history":history,"mode":mode,"items":[row]}),
    )
    .unwrap()
}

#[test]
fn every_spelling_is_one_channel_set() {
    for f in [
        "channels",
        "rrf_channels",
        "rrfChannels",
        "retrieved_by",
        "retrievedBy",
    ] {
        let row =
            json!({"ptr":"events:ref","channels":[] ,(f):["FTS","fts","vector"," vector ",false]});
        assert_eq!(
            gate("full", row, false)[0]["channels"],
            json!(["fts", "vector"])
        );
    }
    assert_eq!(
        gate(
            "full",
            json!({"ptr":"a","channels":["fts"],"rrfChannels":["fts"]}),
            false
        )[0]["channels"],
        json!(["fts"])
    );
}

#[test]
fn intersect_denials_and_warnings() {
    for deny in ["none", "unknown", ""] {
        assert_eq!(
            gate(deny, json!({"ptr":"a","deliveryMode":"full"}), false),
            json!([])
        );
        assert_eq!(
            gate("full", json!({"ptr":"a","delivery_mode":deny}), false),
            json!([])
        );
    }
    let old = json!({"ptr":"a","lifecycleStatus":"superseded","counterfactualWarning":"历史值"});
    assert_eq!(gate("full", old.clone(), false), json!([]));
    assert_eq!(gate("full", old, true)[0]["slot"], 0);
    assert_eq!(
        gate("full", json!({"ptr":"a","revoked":true}), true),
        json!([])
    );
    let hint = gate(
        "hintOnly",
        json!({"ptr":"a","deliveryMode":"full","text":"secret-body"}),
        false,
    );
    assert_eq!(hint[0]["deliveryMode"], "hintOnly");
    assert!(!hint.to_string().contains("secret-body"));
    assert_eq!(run("route",&json!({"mode":"full","items":[{"ptr":"a","scope":"private_owner"},{"ptr":"b","scope":"shared_non_sensitive"}]})).unwrap()[0]["slot"],1);
}

#[test]
fn pointer_projection_never_sends_a_body() {
    let r=run("pack",&json!({"private":true,"cap":180,"items":[
        {"ptr":"events:no","deliveryMode":"none","text":"no!"},
        {"ptr":"events:hint","deliveryMode":"hintOnly","text":"never","kind":"never","counterfactualWarning":"never"},
        {"ptr":"events:yes","text":"full🪁"}]})).unwrap();
    let b = r["block"].as_str().unwrap();
    assert!(
        !b.contains("never")
            && !b.contains("events:no")
            && b.contains("events:hint")
            && b.contains("full🪁")
    );
    assert_eq!(r["entries"][1]["end"], b.encode_utf16().count());
}

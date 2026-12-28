use serde_json::{json, Value as V};
use argent_memory_evidence::run;

fn tail(text: &str, section: &str) -> V {
    json!({"text":format!("<runtime_tail>\npreamble\n\n{text}\n</runtime_tail>"),"sections":[{"id":section,"chars":text.encode_utf16().count()}]})
}
fn plan() -> V {
    run("plan",&json!({"audience":"private","section":"argent-memory-recall","items":[
        {"source":"event","ptr":"loc:1","revision":"r1","excerpt":"甲🪁","mode":"full","line":"[loc:1] 甲🪁","readback":true},
        {"source":"log","ptr":"loc:1","revision":"r1","excerpt":"甲🪁","mode":"full","line":"[loc:1] 甲🪁"},
        {"source":"event","ptr":"loc:2","revision":"r2","excerpt":"乙","mode":"full","line":"[loc:2] 乙"},
        {"source":"event","ptr":"loc:3","mode":"hintOnly","line":"[loc:3]"},
        {"source":"raw","ptr":"loc:4","mode":"full","partial":true,"line":"[loc:4] 节选","excerpt":"节选"}
    ]})).unwrap()
}
fn attempt(text: &str, section: &str, success: bool, seen: V, seq: &str) -> V {
    run("confirm",&json!({"plan":plan(),"tail":tail(text,section),"success":success,"seen":seen,"attempt":seq,"audience":"private"})).unwrap()
}
#[test]
fn final_request_only_and_retries() {
    let text = "[loc:1] 甲🪁\n[loc:2] 乙\n[loc:3]\n[loc:4] 节选";
    let section = "argent-memory-recall";
    let failed = attempt(text, section, false, json!([]), "req-1");
    assert_eq!(failed["counts"]["body"], 0);
    let ok = attempt(text, section, true, failed["seen"].clone(), "req-2");
    assert_eq!(ok["counts"], json!({"body":2,"position":1,"fragment":1}));
    assert_eq!(ok["receipts"][0]["span"], json!([0, 3]));
    assert_ne!(ok["receipts"][0]["origin"], ok["receipts"][1]["origin"]);
    assert_ne!(
        ok["receipts"][0]["attemptKey"],
        failed["receipts"][0]["attemptKey"]
    );
    assert!(!ok.to_string().contains("loc:1") && !plan().to_string().contains("甲"));
    let retry = attempt(text, section, true, ok["seen"].clone(), "req-3");
    assert_eq!(retry["counts"]["body"], 0);
    assert_eq!(retry["receipts"][0]["status"], "duplicate");
    assert_eq!(
        attempt("[loc:2] ", section, true, json!([]), "req-4")["counts"]["body"],
        0
    );
    assert_eq!(
        attempt(text, "note", true, json!([]), "req-5")["counts"]["body"],
        0
    );
    assert_eq!(
        attempt("[loc:3]", section, true, json!([]), "req-6")["counts"]["body"],
        0
    );
}
#[test]
fn partial_excerpt_or_single_reference_never_reinforces() {
    let rows = json!([{"key":"k","ptr":"a#1","coverage":0.6364,"layer":"L0","kind":"body","delivered":true},
                  {"key":"p","ptr":"a#2","layer":"L1","kind":"body","delivered":true}]);
    for (reply, state) in [
        ("美术样稿不能用，主色搭配也不对。", "refuted"),
        ("a#1", "cited"),
        ("我同意 a#1", "supported"),
        ("美术样稿可以用", "mentioned"),
        ("", "unknown"),
    ] {
        let o = run("feedback", &json!({"rows":rows,"reply":reply})).unwrap();
        assert_eq!(o[0]["stance"], state);
        assert_eq!(o[0]["reinforce"], false);
    }
    for key in ["k", "p"] {
        let x=run("feedback",&json!({"rows":rows,"ownerFeedback":{"actor":"user","verified":true,"event":"ev-1","key":key,"stance":"support"}})).unwrap();
        assert_eq!(x[0]["reinforce"], key == "k");
        assert_eq!(x[1]["reinforce"], false);
    }
}

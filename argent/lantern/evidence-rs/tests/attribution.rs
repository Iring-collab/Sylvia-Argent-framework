use serde_json::{json, Value as V};
use argent_memory_evidence::run;
fn rule(op: &str, mut a: V) -> V {
    a["authorized"] = json!(true);
    a["audience"] = json!("private");
    a["sessionId"] = json!("room");
    run(op, &a).unwrap()
}
#[test]
fn blind_replay_all_sixteen() {
    let cases: Vec<V> = serde_json::from_str(include_str!("attribution.json")).unwrap();
    let mut counts = [0usize; 3];
    for c in &cases {
        let v = json!({"role":c["role"],"text":c["document"],"source":"fts","ptr":"ref:x","revision":"rev1"});
        let out = rule("attribute", json!({"query":c["question"],"record":v}));
        let i = match out["grade"].as_str().unwrap() {
            "direct" => 0,
            "qualified" => 1,
            "insufficient" => 2,
            _ => panic!("{out}"),
        };
        counts[i] += 1;
        assert_eq!(
            c["assessment"],
            ["直接", "需限定", "不足"][i],
            "{} -> {}",
            c["id"],
            out
        );
        if let Some(fragment) = c["expected_fragment"].as_str() {
            assert!(
                out["fragment"].as_str().unwrap().contains(fragment),
                "{} -> {}",
                c["id"],
                out
            );
        }
        assert_eq!(out["changesState"], false);
        let receipt = rule(
            "plan",
            json!({"section":"lantern-l0-reflex","items":[{
            "source":"fts","revision":"rev1","ptr":"ref:x","mode":"full","excerpt":v["text"],
            "line":format!("ref:x {}",v["text"].as_str().unwrap())}]}),
        );
        assert_eq!(receipt["entries"][0]["origin"], out["origin"]);
    }
    assert_eq!(counts, [7, 2, 7]);
}
fn statement(text: &str) -> V {
    json!({"ptr":"v4log:room#seq=2","sessionId":"room","seq":2,"revision":"v2","role":"user",
    "origin":"human","actor":"north","audience":"private","verified":true,"text":text})
}
#[test]
fn decisions_are_independent_evidence_never_mutations() {
    for (clause, want) in [
        ("我提议调整", "proposed"),
        ("计划测试", "planned"),
        ("已批准", "approved"),
        ("已完成现场执行", "executed"),
        ("验收通过", "accepted"),
        ("明确撤回之前的授权。", "revoked"),
    ] {
        let e = rule("decisions", json!({"record":statement(clause)}));
        assert_eq!(e["events"][0]["stage"], want, "{clause}");
        assert_eq!(e["changesState"], false);
    }
    for t in [
        "不要取消",
        "没有撤回",
        "如果取消",
        "别撤销授权",
        "小周说我取消了",
        "没有批准",
        "我不打算取消",
        "不要取消，先核对。",
        "她说：撤回授权",
        "“我批准了”是例子",
    ] {
        let e = rule("decisions", json!({"record":statement(t)}));
        assert_eq!(e["events"], json!([]), "{t}");
    }
    for (k, v) in [
        ("role", json!("assistant")),
        ("reported", json!(true)),
        ("verified", json!(false)),
        ("origin", json!("system")),
        ("revoked", json!(true)),
        ("current", json!(false)),
    ] {
        let mut bad = statement("批准方案");
        bad[k] = v;
        assert_eq!(
            rule("decisions", json!({"record":bad}))["events"],
            json!([])
        );
    }
}
#[test]
fn explicit_visible_list_only_and_revisions_never_guess() {
    let text = "候选\n1. 海边\n2. 高原\n3. 丛林";
    let mut r = statement("就第二个吧");
    r["replyTo"] = json!("ref:opts");
    r["visible"] = json!({"ptr":"ref:opts","text":text,"verified":true,"revision":"v11"});
    let f = json!({"ptr":"ref:opts","role":"assistant","seq":1,"verified":true,"sessionId":"room","text":text,"audience":"private","revision":"v11"});
    let choose = |r: &V, lists: V| rule("choice", json!({"reply":r,"lists":lists}));
    let got = choose(&r, json!([f]));
    assert_eq!(got["item"], "高原");
    assert_ne!(got["replyOrigin"], got["listOrigin"]);
    assert_eq!(got["changesState"], false);
    for (key, value) in [
        ("text", json!("1. 高原\n2. 海边\n3. 丛林")),
        ("seq", json!(3)),
        ("revision", json!("v12")),
        ("sessionId", json!("second")),
        ("verified", json!(false)),
        ("current", json!(false)),
        ("revoked", json!(true)),
    ] {
        let mut altered = f.clone();
        altered[key] = value;
        assert_eq!(choose(&r, json!([altered]))["bound"], false);
    }
    assert_eq!(choose(&r, json!([f, f]))["bound"], false);
    for (key, value) in [
        ("replyTo", V::Null),
        ("visible", V::Null),
        ("text", json!("不要选第二个")),
        ("text", json!("如果选第二个")),
        ("text", json!("第二个或第三个吧")),
        ("role", json!("assistant")),
        ("reported", json!(true)),
    ] {
        let mut altered = r.clone();
        altered[key] = value;
        assert_eq!(choose(&altered, json!([f]))["bound"], false);
    }
}
#[test]
fn generalize_direction_names_verbs_and_scope() {
    let ask = |q: &str, t: &str| rule("attribute", json!({"query":q,"record":statement(t)}));
    let a = ask("谁把文档交给小杰？", "小华已经把文档交给小杰。");
    assert_eq!(a["sender"], "小华");
    assert_eq!(a["recipient"], "小杰");
    assert_eq!(a["state"], "executed");
    assert_eq!(
        ask("谁把文档交给小杰？", "小杰把文档交给小华。")["grade"],
        "insufficient"
    );
    assert_eq!(
        ask("我喜欢什么？", "据说我喜欢喝茶。")["grade"],
        "insufficient"
    );
    assert_eq!(
        ask("陆嘉喜欢什么？", "卫佳：我喜欢喝茶。")["grade"],
        "insufficient"
    );
    assert_eq!(
        ask("东厂几月上线？", "西厂5月1日上线。")["grade"],
        "insufficient"
    );
    assert_eq!(
        ask("海港网关的端口是多少？", "海港网关的端口为70000。")["grade"],
        "insufficient"
    );
    let r = rule(
        "feedback",
        json!({"reply":"确认无误 ref:k","ownerFeedback":{"actor":"user","key":"z","event":"u1","verified":true,"stance":"support"},
       "rows":[{"delivered":true,"ptr":"ref:k","layer":"L0","kind":"body","key":"z","evidenceGrade":"qualified"}]}),
    );
    assert_eq!(r[0]["reinforce"], false);
}

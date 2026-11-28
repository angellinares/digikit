use super::*;
use serde_json::json;

#[test]
fn block_events_are_rate_limited_across_cases() {
    let mut received = Vec::new();
    let mut sink = |event| received.push(event);
    let mut observer = Observer::new(Some(&mut sink));
    let start = observer.last_block;
    observer.blocks_at("file#1", 1, 500, start + Duration::from_millis(249));
    observer.blocks_at("file#1", 200, 500, start + Duration::from_millis(250));
    observer.blocks_at("file#2", 1, 800, start + Duration::from_millis(499));
    observer.blocks_at("file#2", 300, 800, start + Duration::from_millis(500));
    assert_eq!(
        serde_json::to_value(received).unwrap(),
        json!([
            {"type": "blockProgress", "id": "file#1", "completed": 200, "total": 500},
            {"type": "blockProgress", "id": "file#2", "completed": 300, "total": 800},
        ])
    );
}

#[test]
fn finished_case_keeps_the_reports_numeric_evidence() {
    let result = json!({
        "case": "signal",
        "status": "fail",
        "checks": [{"kind": "peak", "ok": false, "observed": {"peak": 5}, "expected": {"max": 4}}]
    });
    let mut received = Vec::new();
    let mut sink = |event| received.push(event);
    let mut observer = Observer::new(Some(&mut sink));
    observer.stage(Stage::ModuleChecks);
    observer.start_case("example.toml#1");
    observer.finish_case("example.toml#1", &result);
    assert_eq!(
        serde_json::to_value(received).unwrap(),
        json!([
            {"type": "stage", "stage": "moduleChecks"},
            {"type": "caseStarted", "id": "example.toml#1"},
            {"type": "caseFinished", "id": "example.toml#1", "result": result},
        ])
    );
}

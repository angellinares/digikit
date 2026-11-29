use super::*;

#[test]
fn hook_failure_does_not_pass_unexecuted_peak_and_budget_checks() {
    let case = Case {
        group: "signals",
        name: "silence".into(),
        signal: matrix::Signal::Silence,
        blocks: 24,
        words: matrix::Words::All(0),
        toggle: None,
    };
    let trace = Trace {
        blocks: 1,
        hook_failure: Some("adapter refused the first block".into()),
        ..Trace::default()
    };
    let checks = report_checks(&case, "fixture", &trace, 30_000);
    assert_eq!(checks.len(), 1);
    assert_eq!(checks[0]["kind"], "hook health");
    assert_eq!(checks[0]["ok"], false);
}

use super::*;

#[test]
fn a_stalled_activation_reports_failure_and_retains_its_claim() {
    let mut job = Job {
        kind: peer_renderer::MAGIC,
        provider: 1,
        state: State::Activating(2),
    };
    assert_eq!(job.finish_activation_step(LOADING, 2), LOADING);
    let State::Activating(remaining) = job.state else {
        panic!("activation stopped early")
    };
    assert_eq!(job.finish_activation_step(LOADING, remaining), E_DSP_XFER);
    assert!(matches!(job.state, State::Retiring));
}

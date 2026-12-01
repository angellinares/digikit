use super::*;

fn args(list: &[&str]) -> Vec<std::ffi::OsString> {
    list.iter().map(Into::into).collect()
}

#[test]
fn take_args_removes_only_the_lifecycle_flags() {
    let (l, rest) = Lifecycle::take_args(args(&[
        "--idle-exit",
        "1200",
        "x.syx",
        "--exit-with-stdin",
        "--paused",
    ]))
    .unwrap();
    assert_eq!(l.idle_exit, Some(Duration::from_secs(1200)));
    assert!(l.exit_with_stdin);
    assert_eq!(rest, args(&["x.syx", "--paused"]));
    let (l, rest) = Lifecycle::take_args(args(&["x.syx"])).unwrap();
    assert_eq!(l, Lifecycle::default());
    assert_eq!(rest, args(&["x.syx"]));
}

#[test]
fn idle_exit_needs_a_positive_number() {
    for bad in [
        &["--idle-exit"][..],
        &["--idle-exit", "0"],
        &["--idle-exit", "soon"],
        &["--idle-exit", "-3"],
    ] {
        assert!(Lifecycle::take_args(args(bad)).is_err(), "{bad:?}");
    }
}

#[test]
fn idle_time_counts_from_the_last_request() {
    let activity = Activity::default();
    let t0 = activity.start;
    assert_eq!(
        activity.idle_at(t0 + Duration::from_secs(30)),
        Duration::from_secs(30)
    );
    activity.touch_at(t0 + Duration::from_secs(30));
    assert_eq!(
        activity.idle_at(t0 + Duration::from_secs(50)),
        Duration::from_secs(20)
    );
    // a late-arriving earlier stamp does not move the clock back
    activity.touch_at(t0 + Duration::from_secs(10));
    assert_eq!(
        activity.idle_at(t0 + Duration::from_secs(50)),
        Duration::from_secs(20)
    );
}

#[test]
fn wait_for_end_returns_when_the_reader_is_exhausted() {
    wait_for_end(&b"some bytes then end"[..]);
}

#[test]
fn a_running_job_is_activity_for_the_idle_exit() {
    let activity = Activity::default();
    let t0 = activity.start;
    let limit = Duration::from_secs(60);
    // a job that runs for ten minutes with no request does not end the daemon
    assert!(!idle_expired(
        &activity,
        true,
        limit,
        t0 + Duration::from_secs(600)
    ));
    // the quiet period counts from when the job was last seen, not from the last request
    assert!(!idle_expired(
        &activity,
        false,
        limit,
        t0 + Duration::from_secs(650)
    ));
    assert!(idle_expired(
        &activity,
        false,
        limit,
        t0 + Duration::from_secs(660)
    ));
}

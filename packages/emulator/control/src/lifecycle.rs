//! How a headless daemon ends by itself: after a quiet period (`--idle-exit SECS`) or when its
//! stdin closes (`--exit-with-stdin`, so a daemon dies with the process that started it).

use std::{
    io::Read,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::json;

use crate::controller::Handle;

/// When the last request arrived, readable from any thread.
#[derive(Debug)]
pub struct Activity {
    start: Instant,
    /// Milliseconds after `start` of the last request.
    last_ms: AtomicU64,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            start: Instant::now(),
            last_ms: AtomicU64::new(0),
        }
    }
}

impl Activity {
    /// Record a request at `now`.
    pub fn touch_at(&self, now: Instant) {
        let ms = u64::try_from(now.saturating_duration_since(self.start).as_millis())
            .unwrap_or(u64::MAX);
        self.last_ms.fetch_max(ms, Ordering::Relaxed);
    }

    pub fn touch(&self) {
        self.touch_at(Instant::now());
    }

    /// How long no request has arrived, as of `now`.
    pub fn idle_at(&self, now: Instant) -> Duration {
        let since_start = now.saturating_duration_since(self.start);
        since_start.saturating_sub(Duration::from_millis(self.last_ms.load(Ordering::Relaxed)))
    }
}

/// The lifecycle flags of a daemon.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Lifecycle {
    /// End after this long with no request.
    pub idle_exit: Option<Duration>,
    /// End when stdin reaches end of file.
    pub exit_with_stdin: bool,
}

impl Lifecycle {
    /// Take `--idle-exit SECS` and `--exit-with-stdin` out of `args`; the rest is returned in order.
    pub fn take_args(
        args: impl IntoIterator<Item = std::ffi::OsString>,
    ) -> Result<(Self, Vec<std::ffi::OsString>), String> {
        let mut lifecycle = Self::default();
        let mut rest = Vec::new();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            if arg == "--exit-with-stdin" {
                lifecycle.exit_with_stdin = true;
            } else if arg == "--idle-exit" {
                let secs = args.next().ok_or("--idle-exit requires seconds")?;
                let secs: f64 = secs
                    .to_str()
                    .and_then(|s| s.parse().ok())
                    .filter(|s: &f64| s.is_finite() && *s > 0.0)
                    .ok_or("--idle-exit needs a positive number of seconds")?;
                lifecycle.idle_exit = Some(Duration::from_secs_f64(secs));
            } else {
                rest.push(arg);
            }
        }
        Ok((lifecycle, rest))
    }

    /// Start the watchers: each asks the controller to `quit` when its condition holds.
    pub fn watch(self, handle: &Handle, activity: &Arc<Activity>) -> std::io::Result<()> {
        if let Some(limit) = self.idle_exit {
            let (handle, activity) = (handle.clone(), Arc::clone(activity));
            let poll = (limit / 4).clamp(Duration::from_millis(10), Duration::from_secs(5));
            thread::Builder::new()
                .name("digi-idle-exit".into())
                .spawn(move || {
                    loop {
                        thread::sleep(poll);
                        if idle_expired(&activity, handle.working(), limit, Instant::now()) {
                            eprintln!("digi-emud: no request for {limit:?}, exiting");
                            let _ = handle.call("quit", json!({}));
                            return;
                        }
                    }
                })?;
        }
        if self.exit_with_stdin {
            let handle = handle.clone();
            thread::Builder::new()
                .name("digi-stdin-exit".into())
                .spawn(move || {
                    wait_for_end(std::io::stdin().lock());
                    eprintln!("digi-emud: stdin closed, exiting");
                    let _ = handle.call("quit", json!({}));
                })?;
        }
        Ok(())
    }
}

/// Whether the daemon has been idle for `limit`. A running job is activity: its client may wait for it without sending anything for longer than `limit`.
fn idle_expired(activity: &Activity, working: bool, limit: Duration, now: Instant) -> bool {
    if working {
        activity.touch_at(now);
        return false;
    }
    activity.idle_at(now) >= limit
}

/// Read and discard until end of file or an error.
fn wait_for_end(mut reader: impl Read) {
    let mut buf = [0u8; 256];
    while matches!(reader.read(&mut buf), Ok(n) if n > 0) {}
}

#[cfg(test)]
mod tests;

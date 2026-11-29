//! The fixture state: at most one prepared run, its lifecycle and teardown.
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::boot::CANCEL_GRACE;
use crate::capture::EmulatorCapture;
use crate::fixture::Fixture;
use crate::publish::Reservation;
use crate::slot::Slot;
use crate::spec::{FixtureInfo, ReleaseInfo};

pub(crate) type Shared = Arc<Mutex<Option<Fixture>>>;

/// The count of `open` calls still working inside a fixture folder, with a signal for when it drops.
#[derive(Default)]
pub(crate) struct Openers {
    count: Mutex<usize>,
    signal: Condvar,
}

/// Counts one opener until it drops, after its private directory is gone.
pub(crate) struct OpenerGuard(Arc<Openers>);

impl Openers {
    pub(crate) fn enter(self: &Arc<Self>) -> OpenerGuard {
        *self.count.lock().unwrap_or_else(|e| e.into_inner()) += 1;
        OpenerGuard(Arc::clone(self))
    }

    /// Wait until no opener is left; false when `limit` passed first.
    fn wait_idle(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        let mut count = self.count.lock().unwrap_or_else(|e| e.into_inner());
        while *count > 0 {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            count = match self.signal.wait_timeout(count, left) {
                Ok((count, _)) => count,
                Err(e) => e.into_inner().0,
            };
        }
        true
    }
}

impl Drop for OpenerGuard {
    fn drop(&mut self) {
        *self.0.count.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        self.0.signal.notify_all();
    }
}

/// Cheap to clone: every clone shares the one fixture slot.
#[derive(Clone, Default)]
pub struct Fixtures {
    pub(crate) shared: Shared,
    pub(crate) openers: Arc<Openers>,
    /// Folders of runs without a fixture (`reserve_run`), by run name.
    pub(crate) reserved: Arc<Mutex<HashMap<String, Reservation>>>,
    pub(crate) root: Option<PathBuf>,
}

pub(crate) fn active<'a>(
    state: &'a mut Option<Fixture>,
    run: &str,
) -> Result<&'a mut Fixture, String> {
    state
        .as_mut()
        .filter(|fixture| fixture.info.run == run)
        .ok_or_else(|| "No active target fixture for this run.".into())
}

impl Fixtures {
    /// Fixtures of an explicit checkout root instead of the discovered one.
    pub fn with_root(root: Option<PathBuf>) -> Self {
        Self {
            shared: Shared::default(),
            openers: Arc::default(),
            reserved: Arc::default(),
            root,
        }
    }

    /// Run `op` on the slot under the state lock.
    pub(crate) fn with<T>(
        &self,
        op: impl FnOnce(&mut Option<Fixture>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut state = self.shared.lock().map_err(|e| e.to_string())?;
        op(&mut state)
    }

    /// `project_flow`: the selected phase's card also carries the modules of the project flow (remote keys and the project service).
    pub fn prepare(
        &self,
        module: String,
        device: String,
        project_flow: bool,
    ) -> Result<FixtureInfo, String> {
        if self.with(|slot| Ok(slot.is_some()))? {
            return Err("A target fixture is already running.".to_string());
        }
        // The scan and folder reservation run without the lock; a concurrent prepare is refused below.
        let fixture = Fixture::prepare(self.root.as_deref(), module, device, project_flow)?;
        let info = fixture.info.clone();
        let mut slot = self.shared.lock().map_err(|e| e.to_string())?;
        if slot.is_some() {
            let _ = fs::remove_dir(&info.folder);
            return Err("A target fixture is already running.".into());
        }
        *slot = Some(fixture);
        Ok(info)
    }

    pub fn capture_start(&self, run: &str) -> Result<u64, String> {
        let (id, handle, dir) = self.with(|slot| active(slot, run)?.claim_capture())?;
        // The controller calls run without the state lock, so `close` and `release` are never blocked by them.
        let started = EmulatorCapture::start(&handle, None, Some(&dir));
        let mut orphan = None;
        let mut failure = None;
        self.with(|slot| {
            let fixture = slot.as_mut().filter(|fixture| fixture.info.run == run);
            match (started, fixture) {
                (Ok(capture), Some(fixture)) => orphan = fixture.place_capture(id, capture),
                (Ok(capture), None) => orphan = Some(capture),
                (Err(error), fixture) => {
                    if let Some(fixture) = fixture {
                        fixture.unclaim_capture(id);
                    }
                    failure = Some(error);
                }
            }
            Ok(())
        })?;
        if let Some(error) = failure {
            return Err(error);
        }
        if let Some(capture) = orphan {
            let _ = capture.finish(true);
            return Err("The target fixture was closed while a capture started.".into());
        }
        Ok(id)
    }

    pub fn capture_finish(&self, run: &str, id: u64, cancel: bool) -> Result<Vec<u8>, String> {
        let capture = self.with(|slot| active(slot, run)?.take_capture(id))?;
        capture.finish(cancel)
    }

    /// Close the open phase, or interrupt one that is still booting. Idempotent.
    pub fn close(&self, run: &str) -> Result<(), String> {
        // The slot is taken under the lock and stopped after it, so teardown never blocks other calls.
        let slot = self.with(|state| {
            Ok(
                match state.as_mut().filter(|fixture| fixture.info.run == run) {
                    Some(fixture) => std::mem::replace(&mut fixture.phase, Slot::Closed),
                    None => Slot::Closed,
                },
            )
        })?;
        slot.interrupt();
        Ok(())
    }

    pub fn release(&self, run: &str) -> Result<ReleaseInfo, String> {
        let mut fixture = self.with(|slot| {
            // Only the run's own fixture is released; another run's stays.
            active(slot, run)?;
            Ok(slot.take().expect("active fixture"))
        })?;
        std::mem::replace(&mut fixture.phase, Slot::Closed).interrupt();
        // An opener may still be booting or staging in the folder; wait (bounded) for its private `.target-*` directory to go.
        let settled = self.openers.wait_idle(CANCEL_GRACE);
        Ok(ReleaseInfo {
            folder: fixture.info.folder.clone(),
            pending: !settled,
        })
    }

    /// Release whatever is running; an opening phase is cancelled.
    pub fn shutdown(&self) {
        let fixture = self.shared.lock().ok().and_then(|mut active| active.take());
        if let Some(mut fixture) = fixture {
            std::mem::replace(&mut fixture.phase, Slot::Closed).interrupt();
        }
    }
}

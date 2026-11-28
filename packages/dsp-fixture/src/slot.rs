//! The phase slot of a fixture: closed, opening (booting without the state lock) or open.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;

use digi_control::Handle;
use serde_json::json;
use tempfile::TempDir;

use crate::capture::EmulatorCapture;

pub(crate) enum Slot {
    Closed,
    /// The card is built and the firmware loads without the state lock; `close` and `release` interrupt it.
    Opening(Opening),
    Open(Box<RunningPhase>),
}

pub(crate) struct Opening {
    pub(crate) token: u64,
    pub(crate) cancel: Arc<AtomicBool>,
    pub(crate) handle: Option<Handle>,
}

impl Slot {
    /// Stop whatever the slot holds. An opening phase is cancelled: its opener quits the controller when the load returns.
    pub(crate) fn interrupt(self) {
        match self {
            Slot::Closed => {}
            Slot::Open(running) => drop(running),
            Slot::Opening(opening) => {
                opening.cancel.store(true, Ordering::Relaxed);
                if let Some(handle) = opening.handle {
                    stop(&handle);
                }
            }
        }
    }
}

/// Cancel the running job (a cold boot stops at its next chunk) and quit the controller.
fn stop(handle: &Handle) {
    let _ = handle.call("job.cancel", json!({}));
    let _ = handle.call("quit", json!({}));
}

pub(crate) fn cancelled(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        Err("The target fixture was closed while it opened.".into())
    } else {
        Ok(())
    }
}

/// The PCM capture of a phase. `Starting` reserves the id while the controller calls run outside the state lock.
pub(crate) enum CaptureState {
    Idle,
    Starting(u64),
    Running(u64, EmulatorCapture),
}

pub(crate) struct RunningPhase {
    pub(crate) handle: Handle,
    pub(crate) join: Option<JoinHandle<()>>,
    pub(crate) capture: CaptureState,
    pub(crate) dir: TempDir,
}

impl Drop for RunningPhase {
    fn drop(&mut self) {
        if let CaptureState::Running(_, capture) =
            std::mem::replace(&mut self.capture, CaptureState::Idle)
        {
            let _ = capture.finish(true);
        }
        stop(&self.handle);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

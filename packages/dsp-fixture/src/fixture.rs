//! One reserved run: its identity, its phase slot and its capture counters.
use std::path::PathBuf;
use std::sync::Arc;

use digi_control::Handle;

use crate::capture::EmulatorCapture;
use crate::slot::{CaptureState, RunningPhase, Slot};
use crate::spec::{FixtureInfo, Spec};

pub(crate) struct Fixture {
    pub(crate) info: FixtureInfo,
    pub(crate) spec: Arc<Spec>,
    pub(crate) phase: Slot,
    pub(crate) next_capture: u64,
    pub(crate) next_token: u64,
}

impl Fixture {
    pub(crate) fn running(&mut self) -> Result<&mut RunningPhase, String> {
        match &mut self.phase {
            Slot::Open(running) => Ok(running),
            _ => Err("The target fixture phase is closed.".into()),
        }
    }

    /// Reserve the capture slot of the open phase; the caller starts the capture outside the state lock.
    pub(crate) fn claim_capture(&mut self) -> Result<(u64, Handle, PathBuf), String> {
        let id = self.next_capture;
        let phase = self.running()?;
        if !matches!(phase.capture, CaptureState::Idle) {
            return Err("A fixture capture is already running.".into());
        }
        phase.capture = CaptureState::Starting(id);
        let claim = (id, phase.handle.clone(), phase.dir.path().to_path_buf());
        self.next_capture += 1;
        Ok(claim)
    }

    /// Record the started capture; when the phase went away meanwhile the capture is handed back to be cancelled.
    pub(crate) fn place_capture(
        &mut self,
        id: u64,
        capture: EmulatorCapture,
    ) -> Option<EmulatorCapture> {
        match self.running() {
            Ok(phase) if matches!(phase.capture, CaptureState::Starting(s) if s == id) => {
                phase.capture = CaptureState::Running(id, capture);
                None
            }
            _ => Some(capture),
        }
    }

    /// Give the reservation back after a failed start.
    pub(crate) fn unclaim_capture(&mut self, id: u64) {
        if let Ok(phase) = self.running()
            && matches!(phase.capture, CaptureState::Starting(s) if s == id)
        {
            phase.capture = CaptureState::Idle;
        }
    }

    /// Take the running capture out for finishing outside the state lock.
    pub(crate) fn take_capture(&mut self, id: u64) -> Result<EmulatorCapture, String> {
        let phase = self.running()?;
        match std::mem::replace(&mut phase.capture, CaptureState::Idle) {
            CaptureState::Running(active, capture) if active == id => Ok(capture),
            other => {
                phase.capture = other;
                Err("No matching fixture audio capture.".into())
            }
        }
    }
}

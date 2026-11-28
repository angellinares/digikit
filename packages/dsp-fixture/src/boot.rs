//! Open a phase: build the card and boot the firmware without the state lock, so `close` and `release` can interrupt.
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, mpsc};
use std::time::Duration;

use digi_control::{Config, Handle, Mode, controller};
use serde_json::{Value, json};

use crate::card::{build_card, cache_root};
use crate::checkout::require_directory;
use crate::fixtures::{Fixtures, Shared, active};
use crate::slot::{CaptureState, Opening, RunningPhase, Slot, cancelled};
use crate::spec::{FixturePhase, Spec};

/// The oracle clock of the CLI path: ColdFire instructions per emulated millisecond (`MS` of `tools/patchkit/pk_harness.py`).
const INSTRUCTIONS_PER_MS: u64 = 132_000;
/// The emulated settle the CLI path (`Session.open`) runs after the firmware load, before free running.
const SETTLE_MS: u64 = 300;
/// A cold boot takes minutes; this bounds a boot that never ends.
const BOOT_LIMIT: Duration = Duration::from_secs(20 * 60);
/// A cancelled job answers at its next chunk; this bounds the wait for that answer.
pub(crate) const CANCEL_GRACE: Duration = Duration::from_secs(30);

impl Fixtures {
    pub fn open(&self, run: &str, phase: FixturePhase) -> Result<(), String> {
        let state = &self.shared;
        let (spec, folder, token, cancel, opener) = {
            let mut guard = state.lock().map_err(|e| e.to_string())?;
            let fixture = active(&mut guard, run)?;
            if !matches!(fixture.phase, Slot::Closed) {
                return Err("A phase of this target fixture is already open.".into());
            }
            let token = fixture.next_token;
            fixture.next_token += 1;
            let cancel = Arc::new(AtomicBool::new(false));
            fixture.phase = Slot::Opening(Opening {
                token,
                cancel: Arc::clone(&cancel),
                handle: None,
            });
            (
                Arc::clone(&fixture.spec),
                fixture.info.folder.clone(),
                token,
                cancel,
                self.openers.enter(),
            )
        };
        // Dropped last: `release` waits for it, so the private directory of the boot is gone by then.
        let _opening = opener;
        let booted = boot(state, run, &spec, &folder, phase, token, &cancel);
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        let ours = guard
            .as_mut()
            .filter(|fixture| fixture.info.run == run)
            .filter(|fixture| matches!(&fixture.phase, Slot::Opening(o) if o.token == token));
        match (booted, ours) {
            (Ok(running), Some(fixture)) => {
                fixture.phase = Slot::Open(Box::new(running));
                Ok(())
            }
            (Ok(running), None) => {
                drop(guard); // quits and joins the new controller
                drop(running);
                Err("The target fixture was closed while it opened.".into())
            }
            (Err(error), Some(fixture)) => {
                fixture.phase = Slot::Closed;
                Err(error)
            }
            (Err(error), None) => Err(error),
        }
    }
}

fn boot(
    state: &Shared,
    run: &str,
    spec: &Spec,
    folder: &Path,
    phase: FixturePhase,
    token: u64,
    cancel: &AtomicBool,
) -> Result<RunningPhase, String> {
    require_directory(folder).map_err(|e| e.to_string())?;
    let dir = tempfile::Builder::new()
        .prefix(".target-")
        .tempdir_in(folder)
        .map_err(|e| e.to_string())?;
    let card = build_card(spec, dir.path(), phase, cancel)?;
    cancelled(cancel)?;
    let mut config = Config::new(Some(spec.audio.clone()));
    config.run_dir = dir.path().to_path_buf();
    config.repo_root = Some(spec.root.clone());
    config.snapshot_dir = Some(cache_root(spec).join("snapshots"));
    config.mode = Mode::Paused;
    let (handle, join) = controller::spawn(config);
    let running = RunningPhase {
        handle: handle.clone(),
        join: Some(join),
        capture: CaptureState::Idle,
        dir,
    };
    // Register the controller so `close` and `release` can cancel the boot.
    {
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        match guard
            .as_mut()
            .filter(|fixture| fixture.info.run == run)
            .map(|fixture| &mut fixture.phase)
        {
            Some(Slot::Opening(opening)) if opening.token == token => {
                opening.handle = Some(handle.clone());
            }
            _ => return Err("The target fixture was closed while it opened.".into()),
        }
    }
    let status = load(&handle, spec, &card)?;
    cancelled(cancel)?;
    if status["audio"] != true {
        let reason = status["coupled_note"]
            .as_str()
            .unwrap_or("no coupled audio session");
        return Err(format!("Target fixture boot: {reason}."));
    }
    // The CLI path settles 300 ms of emulated time before it connects.
    handle
        .call(
            "step",
            json!({"instructions": SETTLE_MS * INSTRUCTIONS_PER_MS, "timeout_wall_s": 300}),
        )
        .map_err(|e| format!("Target fixture settle: {e}"))?;
    cancelled(cancel)?;
    // The CLI path's ready contract (`Session.open`): the firmware reached its main UI on a verified filesystem.
    let status = handle
        .call("status", json!({}))
        .map_err(|e| format!("Target fixture status: {e}"))?;
    let cf = &status["cf"];
    if cf["ready"] != true
        || cf["phase"] != "ready"
        || cf["main_ui_reached"] != true
        || cf["filesystem_verified"] == false
    {
        return Err(format!(
            "Target fixture boot is not ready: phase={} main_ui={} fs={}.",
            cf["phase"], cf["main_ui_reached"], cf["filesystem_verified"]
        ));
    }
    handle
        .call("run.mode", json!({"mode": "free"}))
        .map_err(|e| e.to_string())?;
    Ok(running)
}

/// `firmware.load`, bounded: after `BOOT_LIMIT` the boot job is cancelled and its answer awaited for `CANCEL_GRACE`.
fn load(handle: &Handle, spec: &Spec, card: &Path) -> Result<Value, String> {
    let (tx, rx) = mpsc::channel();
    let caller = handle.clone();
    let params = json!({
        "syx": spec.stock,
        "source_sha256": spec.stock_sha,
        "card": card,
        "runtime": true,
        "auto_no": true,
    });
    std::thread::spawn(move || {
        let _ = tx.send(caller.call("firmware.load", params));
    });
    let result = match rx.recv_timeout(BOOT_LIMIT) {
        Ok(result) => result,
        Err(_) => {
            let _ = handle.call("job.cancel", json!({}));
            return match rx.recv_timeout(CANCEL_GRACE) {
                Ok(_) => Err("Target fixture boot exceeded its time limit.".into()),
                Err(_) => Err("Target fixture boot did not stop at its time limit.".into()),
            };
        }
    };
    result.map_err(|e| format!("Target fixture boot: {e}"))
}

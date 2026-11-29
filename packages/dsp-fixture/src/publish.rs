//! Publishing takes and the report into the run's reserved folder.
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use serde_json::Value;

use digi_control::runtime_patch;

use crate::checkout::{REPORT_LIMIT, require_directory, valid_module_id};
use crate::fixtures::Fixtures;
use crate::prepare::reserve_folder;
use crate::spec::RunInfo;

const TAKE_LIMIT: usize = 256 * 1024 * 1024;

/// The reserved folder and identity of a run: publishing writes only there.
#[derive(Clone)]
pub(crate) struct Reservation {
    folder: PathBuf,
    module: String,
    device: String,
}

impl Fixtures {
    /// A prepared fixture's folder, or one reserved by `reserve_run`.
    fn reservation(&self, run: &str) -> Result<Reservation, String> {
        let fixture = self.with(|slot| {
            Ok(slot
                .as_mut()
                .filter(|fixture| fixture.info.run == run)
                .map(|fixture| Reservation {
                    folder: fixture.info.folder.clone(),
                    module: fixture.spec.module.clone(),
                    device: fixture.spec.device.clone(),
                }))
        })?;
        if let Some(reserved) = fixture {
            return Ok(reserved);
        }
        self.reserved
            .lock()
            .map_err(|e| e.to_string())?
            .get(run)
            .cloned()
            .ok_or_else(|| "No active target fixture for this run.".into())
    }

    /// Reserve a report folder for a run that has no emulator fixture (a USB device); the publish calls then take the returned run name.
    pub fn reserve_run(&self, module: String, device: String) -> Result<RunInfo, String> {
        if !valid_module_id(&module) {
            return Err("Choose a lowercase module ID in author/name form.".into());
        }
        let root = runtime_patch::find_root(self.root.as_deref())?;
        let root = fs::canonicalize(&root).map_err(|e| format!("{}: {e}", root.display()))?;
        let folder = reserve_folder(&root)?;
        let run = folder
            .file_name()
            .expect("run folder name")
            .to_string_lossy()
            .into_owned();
        self.reserved.lock().map_err(|e| e.to_string())?.insert(
            run.clone(),
            Reservation {
                folder: folder.clone(),
                module,
                device,
            },
        );
        Ok(RunInfo { run, folder })
    }

    /// The folder of a finished run (`dsp-target-*` under out/runs), for the app to open in the file manager. Nothing else resolves.
    pub fn run_folder(&self, run: &str) -> Result<PathBuf, String> {
        let plain = run.starts_with("dsp-target-")
            && run.len() > "dsp-target-".len()
            && run
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        if !plain {
            return Err("That is not a target run folder.".into());
        }
        let root = runtime_patch::find_root(self.root.as_deref())?;
        let root = fs::canonicalize(&root).map_err(|e| format!("{}: {e}", root.display()))?;
        let runs = crate::checkout::runs_directory(&root, false)
            .map_err(|e| format!("Could not open out/runs: {e}"))?;
        let folder = fs::canonicalize(runs.join(run))
            .map_err(|_| "The report folder is gone.".to_string())?;
        // A symlinked name must not lead outside out/runs.
        let runs = fs::canonicalize(&runs).map_err(|e| format!("{}: {e}", runs.display()))?;
        if folder.parent() != Some(runs.as_path()) {
            return Err("That is not a target run folder.".into());
        }
        if !folder.is_dir() {
            return Err("The report folder is gone.".into());
        }
        Ok(folder)
    }

    /// Write interleaved stereo f32le PCM as `<folder>/<name>.wav`, which must not exist.
    pub fn publish_take(
        &self,
        run: &str,
        name: &str,
        rate: &str,
        pcm: &[u8],
    ) -> Result<String, String> {
        if !valid_take_name(name) {
            return Err(
                "A take name is lowercase letters, digits and hyphens, from a letter.".into(),
            );
        }
        if rate != "48000" {
            return Err("A take must be 48000 Hz.".into());
        }
        if pcm.is_empty() || pcm.len() % 8 != 0 || pcm.len() > TAKE_LIMIT {
            return Err("A take is whole stereo f32 frames of at most 256 MiB.".into());
        }
        let reserved = self.reservation(run)?;
        require_directory(&reserved.folder).map_err(|e| e.to_string())?;
        let path = reserved.folder.join(format!("{name}.wav"));
        write_new(&path, &wav_float32(pcm, 2, 48_000))?;
        Ok(path.display().to_string())
    }

    /// Write the JSON report as `<folder>/target-test.json`, which must not exist.
    pub fn publish_report(&self, run: &str, data: &[u8]) -> Result<String, String> {
        let reserved = self.reservation(run)?;
        check_report(data, &reserved)?;
        require_directory(&reserved.folder).map_err(|e| e.to_string())?;
        let path = reserved.folder.join("target-test.json");
        write_new(&path, data)?;
        Ok(path.display().to_string())
    }

    /// Grab the screen of the open phase and write its frame bytes as `<folder>/failure.oled`, which must not exist.
    pub fn publish_screen(&self, run: &str) -> Result<String, String> {
        let frame = self.rpc(run, "framebuffer.get", None)?;
        let data = frame["data_b64"]
            .as_str()
            .ok_or("The framebuffer reply has no data_b64.")?;
        let bytes = crate::base64::decode(data)?;
        let reserved = self.reservation(run)?;
        require_directory(&reserved.folder).map_err(|e| e.to_string())?;
        let path = reserved.folder.join("failure.oled");
        write_new(&path, &bytes)?;
        Ok(path.display().to_string())
    }
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let dir = path.parent().expect("fixture file parent");
    fs::create_dir_all(dir)
        .and_then(|()| File::create_new(path)?.write_all(bytes))
        .map_err(|e| format!("{}: {e}", path.display()))
}

fn valid_take_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    name.len() <= 32
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A 32-bit float WAV, as `wavBytes` of sharc-rig-kit writes it.
fn wav_float32(pcm: &[u8], channels: u16, rate: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&3u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 4 * u32::from(channels)).to_le_bytes());
    out.extend_from_slice(&(4 * channels).to_le_bytes());
    out.extend_from_slice(&32u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

fn check_report(data: &[u8], reserved: &Reservation) -> Result<(), String> {
    if data.len() as u64 > REPORT_LIMIT {
        return Err("The target report exceeds the report size limit.".into());
    }
    let report: Value =
        serde_json::from_slice(data).map_err(|e| format!("The target report: {e}"))?;
    if report["schema"] == "dk.target-test/1"
        && report["module"] == reserved.module
        && report["target"]["device"] == reserved.device
    {
        Ok(())
    } else {
        Err(format!(
            "The target report is not a dk.target-test/1 report of {} on {}.",
            reserved.module, reserved.device
        ))
    }
}

#[cfg(test)]
mod tests;

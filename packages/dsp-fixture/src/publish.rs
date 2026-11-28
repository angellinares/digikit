//! Publishing takes and the report into the run's reserved folder.
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::checkout::{REPORT_LIMIT, require_directory};
use crate::fixtures::{Fixtures, active};

const TAKE_LIMIT: usize = 256 * 1024 * 1024;

/// The reserved folder and identity of a run: publishing writes only there.
struct Reservation {
    folder: PathBuf,
    module: String,
    device: String,
}

impl Fixtures {
    fn reservation(&self, run: &str) -> Result<Reservation, String> {
        self.with(|slot| {
            let fixture = active(slot, run)?;
            Ok(Reservation {
                folder: fixture.info.folder.clone(),
                module: fixture.spec.module.clone(),
                device: fixture.spec.device.clone(),
            })
        })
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

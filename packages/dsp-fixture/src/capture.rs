//! The emulator's master PCM tap, captured to a private file.
use std::fs::File;
use std::io::Read;
use std::path::Path;

use digi_control::Handle;
use dkaudio::{LIMIT, RATE};
use serde_json::{Value, json};
use tempfile::TempDir;

use crate::rpc::call_method;

pub struct EmulatorCapture {
    handle: Handle,
    session: Option<u64>,
    _dir: TempDir,
    path: String,
}

impl EmulatorCapture {
    pub fn start(
        handle: &Handle,
        session: Option<u64>,
        folder: Option<&Path>,
    ) -> Result<Self, String> {
        let report = call_method(handle, "audio.report", None, session)?;
        let audio = &report["audio"];
        if audio.is_null() {
            return Err("The emulator has no DSP audio session.".into());
        }
        if !audio["pcm_capture_path"].is_null() {
            return Err("An emulator PCM capture is already running.".into());
        }
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        builder.prefix("digikit-dsp-");
        let dir = match folder {
            Some(folder) => builder.tempdir_in(folder),
            None => builder.tempdir(),
        }
        .map_err(|e| e.to_string())?;
        let path = dir.path().join("master.f32le");
        let path = path
            .to_str()
            .ok_or("Invalid emulator PCM capture path.")?
            .to_owned();
        call_method(
            handle,
            "pcm.tap",
            Some(json!({"action": "capture", "path": path})),
            session,
        )?;
        Ok(Self {
            handle: handle.clone(),
            session,
            _dir: dir,
            path,
        })
    }

    fn call(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        call_method(&self.handle, method, params, self.session)
    }

    pub fn finish(self, cancel: bool) -> Result<Vec<u8>, String> {
        let report = self.call("audio.report", None)?;
        let audio = &report["audio"];
        if audio["pcm_capture_path"].as_str() != Some(&self.path) {
            return Err("The emulator PCM capture was interrupted.".into());
        }
        self.call("pcm.tap", Some(json!({"action": "capture_stop"})))?;
        if cancel {
            return Ok(Vec::new());
        }
        if let Some(error) = audio["pcm_capture_error"].as_str() {
            return Err(error.to_owned());
        }
        let sample_count = audio["pcm_capture_count"].as_u64().unwrap_or(0);
        let max_bytes = LIMIT.as_secs() * u64::from(RATE) * 8;
        let mut bytes = Vec::new();
        File::open(&self.path)
            .and_then(|file| file.take(max_bytes + 1).read_to_end(&mut bytes))
            .map_err(|e| format!("Read emulator PCM: {e}"))?;
        let length = bytes.len() as u64;
        if length == 0 || length % 8 != 0 || length / 4 < sample_count || length > max_bytes {
            return Err("The emulator returned incomplete or oversized stereo PCM.".into());
        }
        Ok(bytes)
    }
}

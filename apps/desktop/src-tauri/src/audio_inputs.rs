//! The coupled-audio inputs of a firmware load, resolved from the loaded firmware's device profile: the device's ready snapshot
//! directory (`acceptance.ready_dir`, or `DIGI_EMU_READY_DIR[_<DEVICE>]`) holds the DSP image, the DSP state and the ColdFire snapshot.
use std::path::{Path, PathBuf};

use digi_coupled::AudioOptions;

#[cfg(test)]
mod tests;

/// The resolver for `Config::audio_resolver`: the audio options of the stock firmware with the given SHA-256, read under `root`.
pub fn resolver(root: PathBuf) -> digi_control::AudioResolver {
    std::sync::Arc::new(move |sha| options(&root, sha))
}

fn options(root: &Path, sha: &str) -> Result<AudioOptions, String> {
    let registry = device_profile::Registry::load().map_err(|e| e.to_string())?;
    let (device, firmware) = registry.identify(sha).map_err(|_| {
        format!(
            "firmware {} is not a known stock image: no audio profile",
            &sha[..sha.len().min(12)]
        )
    })?;
    let short = device.short.as_str();
    if device.capabilities.as_ref().is_none_or(|c| c.dsp == "none") {
        return Err(format!("{short} has no DSP"));
    }
    let acceptance = device
        .acceptance
        .as_ref()
        .ok_or_else(|| format!("{short} has no ready snapshot in its device profile"))?;
    let env = if short == "dn2" {
        "DIGI_EMU_READY_DIR".to_string()
    } else {
        format!("DIGI_EMU_READY_DIR_{}", short.to_uppercase())
    };
    let dir = match std::env::var_os(&env) {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(acceptance.ready_dir.as_ref().ok_or_else(|| {
            format!(
                "{short} has no ready snapshot directory ([acceptance].ready_dir is not set in its device profile)"
            )
        })?),
    };
    let dir = if dir.is_absolute() {
        dir
    } else {
        root.join(dir)
    };
    let (image, state, snapshot) = inputs_in(&dir, short, sha)?;
    let core_var = format!("DIGI_SHARC_CORE_LIB_{}", short.to_uppercase());
    if std::env::var_os(&core_var).is_none_or(|v| v.is_empty()) {
        return Err(format!(
            "{short}: SHARC core library not built: run `mise run emu:cores`"
        ));
    }
    let expected_syx = firmware
        .filename
        .as_ref()
        .map(|name| root.join("firmware").join(name))
        .filter(|path| path.exists());
    Ok(AudioOptions {
        image,
        state,
        snapshot,
        buffer_seconds: 0.3,
        playback: true,
        automatic: true,
        expected_syx,
        ..AudioOptions::default()
    })
}

/// The image, state and snapshot files of a ready directory, when they are there and were made for the firmware `sha`.
fn inputs_in(dir: &Path, short: &str, sha: &str) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let files = (
        dir.join("digi-audio-dn2-image.bin"),
        dir.join("digi-audio-m5.snap.dsp"),
        dir.join("digi-audio-m5.snap"),
    );
    if ![&files.0, &files.1, &files.2].iter().all(|f| f.is_file()) {
        return Err(format!(
            "{short} ready snapshot missing in {}: run `mise run emu:ready -- {short}`",
            dir.display()
        ));
    }
    let made_for = std::fs::read(dir.join("SOURCE.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|json| json["syx_sha256"].as_str().map(str::to_string));
    if made_for.is_some_and(|made_for| made_for != sha) {
        return Err(format!(
            "{short} ready snapshot in {} is for another firmware: run `mise run emu:ready -- {short}`",
            dir.display()
        ));
    }
    Ok(files)
}

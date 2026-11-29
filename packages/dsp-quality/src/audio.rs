//! Portable A/B media for the quality report.
use std::{fs, path::Path};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::listening::{RATE, Stems};

const CHANNELS: usize = 2;
const RMS_WINDOW: usize = RATE as usize / 100;
const MAX_WAV_BYTES: usize = 32 * 1024 * 1024;

/// Both renders use the same stems and each has exactly one stereo frame per input frame.
/// Preserve the samples as recorded, including the level and time of each frame.
pub(crate) fn write_comparison(
    out: &Path,
    input: &Stems,
    settings: &Value,
    (baseline_label, baseline): (&str, &[f32]),
    (candidate_label, candidate): (&str, &[f32]),
) -> Result<Value, String> {
    let frames = input.dry.len();
    if frames == 0
        || input.send.len() != frames
        || baseline.len() != frames * CHANNELS
        || candidate.len() != baseline.len()
        || baseline.iter().chain(candidate).any(|x| !x.is_finite())
    {
        return Err(
            "Expected finite interleaved stereo A/B renders aligned to the shared input frames."
                .into(),
        );
    }
    if baseline.len() > (MAX_WAV_BYTES - 44) / size_of::<f32>() {
        return Err("Listening WAV exceeds the 32 MiB preview limit.".into());
    }
    let dir = out.join("quality-media");
    fs::create_dir_all(&dir).map_err(|e| format!("Create {}: {e}", dir.display()))?;
    let root = out
        .canonicalize()
        .map_err(|e| format!("{}: {e}", out.display()))?;
    if dir
        .canonicalize()
        .map_err(|e| format!("{}: {e}", dir.display()))?
        != root.join("quality-media")
    {
        return Err("quality-media must be a directory inside the report folder.".into());
    }
    let input_sha256 = input.input_sha256();
    let (baseline_name, baseline_hash) = save(&dir, "audio", "wav", &wav(baseline))?;
    let (candidate_name, candidate_hash) = save(&dir, "audio", "wav", &wav(candidate))?;
    let side = |name: &str, hash: &str, samples: &[f32], (peak, rms)| {
        json!({
            "file": name,
            "inputSha256": input_sha256,
            "wavSha256": hash,
            "device": settings["device"],
            "tap": settings["tap"],
            "summary": { "rmsDbfs": rms, "fingerprint": {
                "peak_db": peak,
                "rate": RATE,
                "channels": CHANNELS,
                "frames": frames,
                "rms_window": RMS_WINDOW,
                "rms_db": envelope(samples),
            } },
        })
    };
    let channels = compare_pcm(baseline, candidate);
    let a = levels(baseline);
    let b = levels(candidate);
    let comparison = json!({
        "schema": "dk.audio-compare/1",
        "baseline": side(&baseline_name, &baseline_hash, baseline, a),
        "candidate": side(&candidate_name, &candidate_hash, candidate, b),
        "inputMatch": "same",
        "delta": { "peakDbfs": b.0 - a.0, "rmsDbfs": b.1 - a.1 },
        "settings": settings,
        "warnings": (baseline == candidate).then_some("The two WAV renders contain identical samples.").into_iter().collect::<Vec<_>>(),
        "pcm": { "mode": "as-recorded", "identical": baseline == candidate, "channels": channels },
        "plots": [],
    });
    let bytes = serde_json::to_vec(&comparison).map_err(|e| format!("Encode comparison: {e}"))?;
    let (name, _) = save(&dir, "comparison", "json", &bytes)?;
    Ok(json!({
        "file": format!("quality-media/{name}"),
        "baseline": { "file": baseline_label, "wav": format!("quality-media/{baseline_name}") },
        "candidate": { "file": candidate_label, "wav": format!("quality-media/{candidate_name}") },
        "plots": [],
    }))
}

fn save(dir: &Path, stem: &str, extension: &str, bytes: &[u8]) -> Result<(String, String), String> {
    let digest = format!("{:x}", Sha256::digest(bytes));
    let name = format!("{stem}-{digest}.{extension}");
    let file = dir.join(&name);
    crate::output::publish(&file, bytes).map_err(|e| format!("Write {}: {e}", file.display()))?;
    Ok((name, digest))
}

fn wav(samples: &[f32]) -> Vec<u8> {
    let frame_bytes = (CHANNELS * size_of::<f32>()) as u16;
    let data_bytes = size_of_val(samples) as u32;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
    wav.extend_from_slice(&(CHANNELS as u16).to_le_bytes());
    wav.extend_from_slice(&RATE.to_le_bytes());
    wav.extend_from_slice(&(RATE * u32::from(frame_bytes)).to_le_bytes());
    wav.extend_from_slice(&frame_bytes.to_le_bytes());
    wav.extend_from_slice(&(size_of::<f32>() as u16 * 8).to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    wav.extend(samples.iter().flat_map(|sample| sample.to_le_bytes()));
    wav
}

fn levels(samples: &[f32]) -> (f64, f64) {
    let (peak, energy) = samples
        .iter()
        .map(|&x| f64::from(x))
        .fold((0.0_f64, 0.0_f64), |(peak, sum), x| {
            (peak.max(x.abs()), sum + x * x)
        });
    (
        (20.0 * peak.log10()).max(-200.0),
        (10.0 * (energy / samples.len() as f64).log10()).max(-200.0),
    )
}

fn envelope(samples: &[f32]) -> Vec<f64> {
    let (windows, _) = samples.as_chunks::<{ RMS_WINDOW * CHANNELS }>();
    windows
        .iter()
        .map(|window| {
            let energy = window.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>();
            let db = (10.0 * (energy / window.len() as f64).log10()).max(-200.0);
            (db * 100.0).round() / 100.0
        })
        .collect()
}

fn compare_pcm(baseline: &[f32], candidate: &[f32]) -> Vec<Value> {
    let frames = baseline.len() / CHANNELS;
    (0..CHANNELS)
        .map(|channel| {
            let mut changed = 0;
            let mut peak = 0.0f64;
            let mut squared = 0.0;
            for i in (channel..baseline.len()).step_by(CHANNELS) {
                let delta = f64::from(candidate[i]) - f64::from(baseline[i]);
                changed += usize::from(delta != 0.0);
                peak = peak.max(delta.abs());
                squared += delta * delta;
            }
            json!({
                "channel": channel + 1,
                "changedSamples": changed,
                "maxAbs": peak,
                "rms": (squared / frames as f64).sqrt(),
            })
        })
        .collect()
}

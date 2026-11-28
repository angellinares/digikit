//! Comparison against the rig's existing SHA-256 and v2 numeric PCM pins.

mod measurements;

use std::{fs, io, path::Path};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use measurements::measure;
pub(crate) use measurements::{BANDS, band_centers, band_levels};

#[derive(Deserialize)]
struct PinVersion {
    version: u32,
    exact: Option<Value>,
}

#[derive(Deserialize)]
struct Fingerprint {
    rate: u32,
    channels: u32,
    frames: usize,
    onset: i64,
    peak_db: f64,
    rms_window: usize,
    rms_db: Vec<f64>,
    #[serde(rename = "bandDb")]
    band_db: Vec<f64>,
    #[serde(rename = "bandHz")]
    band_hz: Vec<f64>,
    periodic: Option<Periodic>,
    block: Option<usize>,
    block_rms: Option<Vec<f64>>,
    #[serde(default)]
    tolerance: Tolerance,
}

#[derive(Deserialize, Serialize)]
struct Periodic {
    pitch: Pitch,
    crest: f64,
    crest_settled: Option<f64>,
    harmonics_db: Vec<f64>,
}

#[derive(Deserialize, Serialize)]
struct Pitch {
    hz: f64,
    midi: f64,
}

#[derive(Deserialize, Serialize)]
#[serde(default)]
struct Tolerance {
    onset: u64,
    level_db: f64,
    band_db: f64,
    pitch_cents: f64,
    harmonic_db: f64,
    crest_pct: f64,
    band_floor_db: f64,
    rms_floor_db: f64,
    harmonic_floor_db: f64,
}

impl Default for Tolerance {
    fn default() -> Self {
        Self {
            onset: 0,
            level_db: 0.1,
            band_db: 0.5,
            pitch_cents: 1.0,
            harmonic_db: 1.0,
            crest_pct: 0.5,
            band_floor_db: 60.0,
            rms_floor_db: -90.0,
            harmonic_floor_db: -80.0,
        }
    }
}

pub(crate) fn evaluate(
    dir: &Path,
    module: &str,
    device: &str,
    name: &str,
    samples: &[f32],
    expected: &mut Value,
    observed: &mut Value,
) -> Result<Option<String>, String> {
    let path =
        dir.join("fingerprint")
            .join(format!("{}.{device}.{}.json", slug(module), slug(name)));
    let pinned = match fs::read_to_string(&path) {
        Ok(contents) => Some(contents),
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(err) => return Err(format!("{}: {err}", path.display())),
    };
    let mut hash = Sha256::new();
    for sample in samples {
        hash.update(sample.to_le_bytes());
    }
    let hash = format!("{:x}", hash.finalize());
    observed["sha256"] = json!(hash);
    if let Some(contents) = pinned {
        let version: PinVersion =
            serde_json::from_str(&contents).map_err(|e| format!("{}: {e}", path.display()))?;
        if version.version == 2 && version.exact.is_none() && expected["exact"] != true {
            let pin: Fingerprint =
                serde_json::from_str(&contents).map_err(|e| format!("{}: {e}", path.display()))?;
            let got = measure(samples);
            let (differences, rms) = pin.compare(&got)?;
            let obj = expected
                .as_object_mut()
                .expect("check settings are an object");
            obj.remove("sha256");
            obj.remove("exact");
            expected["mode"] = json!("fingerprint");
            expected["fingerprint"] = pin.summary();
            expected["tolerance"] = json!(pin.tolerance);
            observed["fingerprint"] = got.summary();
            observed["differences"] = json!(differences);
            observed["rmsComparison"] = json!({"rms": rms});
            return Ok((!differences.is_empty()).then(|| differences.join("; ")));
        }
    }
    expected["mode"] = json!("sha256");
    let sha = expected["sha256"]
        .as_str()
        .ok_or("same-as requires sha256")?;
    Ok((hash != sha).then(|| format!("the words hash is {hash}, the pin is {sha}")))
}

fn slug(s: &str) -> String {
    s.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase()
}

impl Fingerprint {
    fn summary(&self) -> Value {
        let mut result = json!({
            "rate": self.rate, "channels": self.channels, "frames": self.frames, "onset": self.onset,
            "peak_db": self.peak_db, "stereo": null, "periodic": self.periodic, "bandDb": self.band_db,
            "rms_db": series(&self.rms_db, self.rms_window),
        });
        if let Some(blocks) = &self.block_rms {
            result["block_rms"] = series(blocks, self.block.unwrap_or(32));
        }
        result
    }

    fn compare(&self, got: &Self) -> Result<(Vec<String>, Value), String> {
        let tol = &self.tolerance;
        let mut differences = Vec::new();
        if self.rate != got.rate || self.channels != got.channels {
            differences.push(format!(
                "format {} Hz × {}, the pin has {} Hz × {}",
                got.rate, got.channels, self.rate, self.channels
            ));
            return Ok((differences, Value::Null));
        }
        if self.band_db.len() != got.band_db.len() || self.band_hz.len() != got.band_db.len() {
            return Err("PCM pin must contain all 64 frequency bands".into());
        }
        if self.frames != got.frames {
            differences.push(format!(
                "{} frames, the pin has {}",
                got.frames, self.frames
            ));
        }
        if got.onset.abs_diff(self.onset) > tol.onset {
            differences.push(format!(
                "onset {} frames, the pin has {}",
                got.onset, self.onset
            ));
        }
        if (got.peak_db - self.peak_db).abs() > tol.level_db {
            differences.push(format!("peak {:+.2} dB", got.peak_db - self.peak_db));
        }
        let mut worst = None;
        for (i, (&p, &g)) in self.rms_db.iter().zip(&got.rms_db).enumerate() {
            let delta = (g - p).abs();
            if p.max(g) > tol.rms_floor_db && worst.is_none_or(|(_, value)| delta > value) {
                worst = Some((i, delta));
            }
        }
        if let Some((i, delta)) = worst.filter(|&(_, delta)| delta > tol.level_db) {
            differences.push(format!(
                "level changed {delta:.2} dB at {} ms",
                i * self.rms_window * 1000 / self.rate as usize
            ));
        }
        // V2 pins with no 10 ms windows use the original per-block RMS floor.
        if self.rms_db.is_empty() && self.block == got.block {
            if let Some((p, g)) = self.block_rms.as_ref().zip(got.block_rms.as_ref()) {
                let floor = max(p) * 1e-3;
                if let Some((i, (&a, &b))) = p.iter().zip(g).enumerate().find(|(_, (a, b))| {
                    a.max(**b) > floor
                        && (measurements::db20(**a) - measurements::db20(**b)).abs() > tol.level_db
                }) {
                    differences.push(format!("level changed in block {i} ({a} -> {b})"));
                }
            }
        }
        let floor = max(&self.band_db).max(max(&got.band_db)) - tol.band_floor_db;
        for (i, (&p, &g)) in self.band_db.iter().zip(&got.band_db).enumerate() {
            if p.max(g) > floor && (g - p).abs() > tol.band_db {
                differences.push(format!("band {:.0} Hz {:+.2} dB", self.band_hz[i], g - p));
            }
        }
        match (&self.periodic, &got.periodic) {
            (Some(p), Some(g)) => {
                let cents = 1200.0 * (g.pitch.hz / p.pitch.hz).log2();
                if cents.abs() > tol.pitch_cents {
                    differences.push(format!("pitch {cents:+.2} cents"));
                }
                let crest = 100.0 * (g.crest - p.crest) / p.crest;
                if crest.abs() > tol.crest_pct {
                    differences.push(format!("crest factor {crest:+.2}%"));
                }
                if p.harmonics_db.len() != g.harmonics_db.len() {
                    return Err("PCM pin has an invalid count of harmonics".into());
                }
                for (h, (&p, &g)) in p.harmonics_db.iter().zip(&g.harmonics_db).enumerate() {
                    if p.max(g) > tol.harmonic_floor_db && (g - p).abs() > tol.harmonic_db {
                        differences.push(format!("harmonic {} {:+.2} dB", h + 2, g - p));
                    }
                }
            }
            (Some(p), None) => differences.push(format!(
                "no longer periodic (the pin has {} Hz)",
                p.pitch.hz
            )),
            (None, Some(g)) if !self.rms_db.is_empty() => {
                differences.push(format!("periodic now ({} Hz)", g.pitch.hz))
            }
            _ => {}
        }
        Ok((
            differences,
            json!({
                "window": self.rms_window,
                "windows": self.rms_db.len().min(got.rms_db.len()),
                "at": worst.map(|(i, _)| i),
                "maxAbsDeltaDb": worst.map(|(_, delta)| delta),
            }),
        ))
    }
}

fn max(values: &[f64]) -> f64 {
    values.iter().copied().fold(f64::NEG_INFINITY, f64::max)
}

fn series(values: &[f64], window: usize) -> Value {
    let min = values.iter().copied().fold(f64::INFINITY, f64::min);
    json!({"window": window, "count": values.len(), "min": min, "max": max(values)})
}

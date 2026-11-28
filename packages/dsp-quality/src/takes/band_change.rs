//! How a take differs from another in band levels over time: level, spectral shape and moving notches.

use serde_json::{Map, Value, json};

use super::signal::number;
use crate::fingerprint::{BANDS, band_centers, band_levels};

const ONSET_FRACTION: f32 = 1e-3;
const MIN_WINDOWS_PER_BAND: usize = 3;
const DEFAULT_WINDOW: usize = 8192;
const DEFAULT_FLOOR_DB: f64 = -80.0;
/// Bounds the check reads: each present at the top level must hold; `any_of` holds when one of its bounds does.
const BOUNDS: &[&str] = &[
    "min_level_delta_db",
    "max_level_delta_db",
    "min_abs_level_delta_db",
    "min_spectral_change_db",
    "min_time_variation_db",
];

/// The measurements of `x` against `other`. Both are aligned at the first frame above 0.1 % of their peak.
pub(super) struct BandChange {
    onset: usize,
    other_onset: usize,
    frames: usize,
    windows: usize,
    window_frames: usize,
    floor_db: f64,
    level_delta_db: f64,
    bands_measured: usize,
    spectral_change_db: f64,
    spectral_change_mean_db: f64,
    spectral_change_hz: f64,
    time_variation_db: f64,
    time_variation_mean_db: f64,
    time_variation_hz: f64,
}

fn onset_of(x: &[f32], label: &str) -> Result<usize, String> {
    let top = x.iter().fold(0.0_f32, |top, v| top.max(v.abs()));
    if !(top > 1e-6) {
        return Err(format!("{label} signal is silent"));
    }
    Ok(x.iter()
        .position(|v| v.abs() > top * ONSET_FRACTION)
        .unwrap_or(0))
}

fn energy(x: &[f32]) -> f64 {
    x.iter().map(|&v| f64::from(v).powi(2)).sum()
}

fn mean(x: &[f64]) -> f64 {
    x.iter().sum::<f64>() / x.len() as f64
}

fn std_dev(x: &[f64]) -> f64 {
    let m = mean(x);
    mean(&x.iter().map(|v| (v - m).powi(2)).collect::<Vec<_>>()).sqrt()
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// The index of the largest value and the value, or nothing for an empty list.
fn top(values: &[f64]) -> Option<(usize, f64)> {
    values
        .iter()
        .copied()
        .enumerate()
        .fold(None, |best, (i, v)| match best {
            Some((_, b)) if b >= v => best,
            _ => Some((i, v)),
        })
}

pub(super) fn measure(
    x: &[f32],
    other: &[f32],
    window: usize,
    floor: f64,
) -> Result<BandChange, String> {
    let onset = onset_of(x, "the")?;
    let other_onset = onset_of(other, "the other")?;
    let frames = (x.len() - onset).min(other.len() - other_onset);
    let windows = frames / window.max(1);
    if windows < 1 {
        return Err(format!(
            "the signals hold less than one {window}-frame window after the onset"
        ));
    }
    let span = windows * window;
    let a = &x[onset..onset + span];
    let b = &other[other_onset..other_onset + span];
    let level_delta = 10.0 * (energy(a).max(1e-30) / energy(b).max(1e-30)).log10();

    let mut deltas: Vec<Vec<f64>> = vec![Vec::new(); BANDS];
    for w in 0..windows {
        let at = w * window;
        let la = band_levels(&a[at..at + window]);
        let lb = band_levels(&b[at..at + window]);
        for band in 0..BANDS {
            if la[band].max(lb[band]) > floor {
                deltas[band].push(la[band].max(floor) - lb[band].max(floor));
            }
        }
    }
    let hz = band_centers();
    let measured: Vec<(usize, &Vec<f64>)> = deltas
        .iter()
        .enumerate()
        .filter(|(_, v)| v.len() >= MIN_WINDOWS_PER_BAND)
        .collect();
    let spectral: Vec<f64> = measured
        .iter()
        .map(|(_, v)| {
            mean(
                &v.iter()
                    .map(|d| (d - level_delta).abs())
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    let variation: Vec<f64> = measured.iter().map(|(_, v)| std_dev(v)).collect();
    let centre = |i: usize| (hz[measured[i].0] * 10.0).round() / 10.0;
    let s = top(&spectral);
    let v = top(&variation);
    let mean_or_zero = |values: &[f64]| if values.is_empty() { 0.0 } else { mean(values) };
    Ok(BandChange {
        onset,
        other_onset,
        frames: span,
        windows,
        window_frames: window,
        floor_db: floor,
        level_delta_db: round3(level_delta),
        bands_measured: measured.len(),
        spectral_change_db: round3(s.map_or(0.0, |(_, v)| v)),
        spectral_change_mean_db: round3(mean_or_zero(&spectral)),
        spectral_change_hz: s.map_or(0.0, |(i, _)| centre(i)),
        time_variation_db: round3(v.map_or(0.0, |(_, v)| v)),
        time_variation_mean_db: round3(mean_or_zero(&variation)),
        time_variation_hz: v.map_or(0.0, |(i, _)| centre(i)),
    })
}

impl BandChange {
    fn bound(&self, key: &str, limit: f64) -> Option<String> {
        let (what, value, below) = match key {
            "min_level_delta_db" => ("level delta", self.level_delta_db, true),
            "max_level_delta_db" => ("level delta", self.level_delta_db, false),
            "min_abs_level_delta_db" => ("level delta magnitude", self.level_delta_db.abs(), true),
            "min_spectral_change_db" => ("spectral change", self.spectral_change_db, true),
            _ => ("time variation", self.time_variation_db, true),
        };
        // The band metrics need signal in a band for several windows; with none, they measured nothing (not zero change).
        if what != "level delta" && what != "level delta magnitude" && self.bands_measured == 0 {
            return Some(format!(
                "{what} is unmeasured: no band stayed above {} dB for {MIN_WINDOWS_PER_BAND} of the {} windows of {} frames \
                 (the stimulus is too short or too quiet)",
                self.floor_db, self.windows, self.window_frames
            ));
        }
        let fails = if below { value < limit } else { value > limit };
        fails.then(|| {
            format!(
                "{what} {value} dB is {} {limit} dB",
                if below { "below" } else { "above" }
            )
        })
    }

    fn evidence(&self) -> Value {
        json!({
            "frames": self.frames,
            "windows": self.windows,
            "window_frames": self.window_frames,
            "onset": self.onset,
            "other_onset": self.other_onset,
            "band_floor_db": self.floor_db,
            "level_delta_db": self.level_delta_db,
            "bands_measured": self.bands_measured,
            "spectral_change_db": self.spectral_change_db,
            "spectral_change_mean_db": self.spectral_change_mean_db,
            "spectral_change_hz": self.spectral_change_hz,
            "time_variation_db": self.time_variation_db,
            "time_variation_mean_db": self.time_variation_mean_db,
            "time_variation_hz": self.time_variation_hz,
        })
    }
}

/// `band-change` of the take against `other`. Bounds: `min_level_delta_db`, `max_level_delta_db`, `min_abs_level_delta_db`,
/// `min_spectral_change_db`, `min_time_variation_db` (all must hold); `any_of` is a table of the same bounds of which one must hold.
/// `window_frames` (8192) and `band_floor_db` (-80) set the analysis.
pub(super) fn check(
    spec: &Map<String, Value>,
    x: &[f32],
    other: &[f32],
    evidence: &mut Map<String, Value>,
) -> Result<Option<String>, String> {
    let all: Vec<(&str, f64)> = BOUNDS
        .iter()
        .filter(|key| spec.contains_key(**key))
        .map(|&key| number(spec, key).map(|limit| (key, limit)))
        .collect::<Result<_, _>>()?;
    let any: Vec<(&str, f64)> = match spec.get("any_of") {
        None => Vec::new(),
        Some(Value::Object(table)) => table
            .iter()
            .map(
                |(key, value)| match BOUNDS.iter().find(|&&known| known == key) {
                    Some(&known) => value
                        .as_f64()
                        .map(|limit| (known, limit))
                        .ok_or_else(|| format!("any_of {key} must be a number")),
                    None => Err(format!("any_of has an unknown bound \"{key}\"")),
                },
            )
            .collect::<Result<_, _>>()?,
        Some(_) => return Err("any_of is a table of bounds".into()),
    };
    if all.is_empty() && any.is_empty() {
        return Err(format!("band-change needs one of {}", BOUNDS.join(", ")));
    }
    let window =
        spec.get("window_frames")
            .map_or(Ok(DEFAULT_WINDOW as f64), |_| number(spec, "window_frames"))? as usize;
    let floor = spec
        .get("band_floor_db")
        .map_or(Ok(DEFAULT_FLOOR_DB), |_| number(spec, "band_floor_db"))?;
    let measured = measure(x, other, window, floor)?;
    if let Value::Object(numbers) = measured.evidence() {
        evidence.extend(numbers);
    }
    let mut failures: Vec<String> = all
        .iter()
        .filter_map(|&(key, limit)| measured.bound(key, limit))
        .collect();
    if !any.is_empty() {
        let misses: Vec<String> = any
            .iter()
            .filter_map(|&(key, limit)| measured.bound(key, limit))
            .collect();
        if misses.len() == any.len() {
            failures.push(format!("none of the bounds holds: {}", misses.join("; ")));
        }
    }
    Ok((!failures.is_empty()).then(|| failures.join("; ")))
}

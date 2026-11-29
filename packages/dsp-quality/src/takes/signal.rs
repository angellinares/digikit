//! Kinds of one signal that the rig's effect checks do not have: `rms`, `dc`, `silent-after`, `decay-time`, `pitch-hz`, `differs`.

use serde_json::{Map, Value, json};

const BLOCK: usize = 32;
const FS: f64 = 48_000.0;

pub(super) fn number(spec: &Map<String, Value>, key: &str) -> Result<f64, String> {
    spec.get(key)
        .and_then(Value::as_f64)
        .ok_or_else(|| format!("the check needs a number \"{key}\""))
}

fn optional(spec: &Map<String, Value>, key: &str) -> Option<f64> {
    spec.get(key).and_then(Value::as_f64)
}

fn in_range(what: &str, value: f64, spec: &Map<String, Value>) -> Option<String> {
    if let Some(min) = optional(spec, "min").filter(|&min| value < min) {
        return Some(format!("{what} {value} is below {min}"));
    }
    optional(spec, "max")
        .filter(|&max| value > max)
        .map(|max| format!("{what} {value} is above {max}"))
}

/// The samples of `blocks = [first, end)` (32-frame blocks), or all of them.
pub(super) fn range<'a>(spec: &Map<String, Value>, x: &'a [f32]) -> Result<&'a [f32], String> {
    let Some(blocks) = spec.get("blocks") else {
        return Ok(x);
    };
    let pair = blocks
        .as_array()
        .filter(|pair| pair.len() == 2)
        .and_then(|pair| Some((pair[0].as_u64()?, pair[1].as_u64()?)))
        .ok_or("blocks is [first, end) with whole numbers")?;
    let at = |block: u64| (block as usize).saturating_mul(BLOCK).min(x.len());
    let (first, end) = (at(pair.0), at(pair.1));
    Ok(&x[first..end.max(first)])
}

fn peak(x: &[f32]) -> f64 {
    x.iter()
        .fold(0.0_f64, |top, &v| top.max(f64::from(v).abs()))
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|&v| f64::from(v).powi(2)).sum::<f64>() / x.len().max(1) as f64).sqrt()
}

pub(super) fn check(
    kind: &str,
    spec: &Map<String, Value>,
    full: &[f32],
    other: &[f32],
    evidence: &mut Map<String, Value>,
) -> Result<Option<String>, String> {
    let x = range(spec, full)?;
    Ok(match kind {
        "rms" => {
            let value = rms(x);
            evidence.insert("rms".into(), json!(value));
            in_range("RMS", value, spec)
        }
        "dc" => {
            let dc = x.iter().map(|&v| f64::from(v)).sum::<f64>() / x.len().max(1) as f64;
            evidence.insert("dc".into(), json!(dc));
            let max = number(spec, "max")?;
            (dc.abs() > max).then(|| format!("DC offset {dc} is beyond {max}"))
        }
        "silent-after" => {
            let block = number(spec, "block")?;
            let max = optional(spec, "max").unwrap_or(0.0);
            let after = &full[((block as usize) * BLOCK).min(full.len())..];
            let top = peak(after);
            evidence.insert("peak".into(), json!(top));
            (top > max).then(|| format!("the signal is not silent after block {block}: peak {top}"))
        }
        "decay-time" => {
            let db = number(spec, "db")?;
            let envelope: Vec<f64> = x.chunks_exact(BLOCK).map(rms).collect();
            let loudest = envelope
                .iter()
                .enumerate()
                .fold(0, |top, (i, &v)| if v > envelope[top] { i } else { top });
            let limit = envelope.get(loudest).copied().unwrap_or(0.0) * 10_f64.powf(db / 20.0);
            let last = envelope
                .iter()
                .enumerate()
                .filter(|&(i, &v)| i >= loudest && v >= limit)
                .map(|(i, _)| i as i64)
                .last()
                .unwrap_or(-1);
            if last + 1 >= envelope.len() as i64 {
                evidence.insert("seconds".into(), Value::Null);
                Some(format!("the level never falls below {db} dB of its peak"))
            } else {
                let seconds = ((last + 1 - loudest as i64) * BLOCK as i64) as f64 / FS;
                evidence.insert("seconds".into(), json!(seconds));
                in_range(&format!("decay to {db} dB takes (s)"), seconds, spec)
            }
        }
        "pitch-hz" => {
            if spec.get("method").is_some_and(|m| m != "crossings") {
                return Err("pitch-hz on a take supports method \"crossings\" only".into());
            }
            let want = match optional(spec, "expect") {
                Some(hz) => hz,
                None => 440.0 * 2_f64.powf((number(spec, "note")? - 69.0) / 12.0),
            };
            let cents_limit = optional(spec, "cents").unwrap_or(1.0);
            let skip = optional(spec, "skip_periods")
                .map_or(0, |periods| (periods * FS / want).floor() as usize)
                .min(x.len());
            let y = &x[skip..];
            let mut crossings = Vec::new();
            for (i, pair) in y.windows(2).enumerate() {
                if pair[0] < 0.0 && pair[1] >= 0.0 {
                    crossings.push(i as f64 + f64::from(-pair[0]) / f64::from(pair[1] - pair[0]));
                }
            }
            if crossings.len() < 3 {
                return Err("fewer than two periods".into());
            }
            let hz =
                FS * (crossings.len() - 1) as f64 / (crossings[crossings.len() - 1] - crossings[0]);
            let cents = 1200.0 * (hz / want).log2();
            evidence.insert("hz".into(), json!(hz));
            evidence.insert("cents".into(), json!(cents));
            evidence.insert("expectedHz".into(), json!(want));
            evidence.insert("skippedSamples".into(), json!(skip));
            (cents.abs() >= cents_limit).then(|| {
                format!("pitch {hz} Hz is {cents:.3} cents from {want} Hz (limit {cents_limit})")
            })
        }
        "differs" => {
            let frames = x.len().min(other.len());
            let diff = x[..frames]
                .iter()
                .zip(other)
                .fold(0.0_f64, |top, (&a, &b)| {
                    top.max((f64::from(a) - f64::from(b)).abs())
                });
            evidence.insert("maxAbsDiff".into(), json!(diff));
            evidence.insert("framesCompared".into(), json!(frames));
            (diff <= 0.0).then(|| "the two signals are equal".to_string())
        }
        other => return Err(format!("{other} is not measured here")),
    })
}

//! Measurements and report evidence for machine cases.

use super::{
    MachineSpec, Trace,
    signal::{self, BLOCK, FS},
};
use serde_json::{Value, json};
use std::{fs, path::Path};

pub(super) fn kind(declaration: &Value) -> &str {
    declaration["kind"].as_str().unwrap_or("unknown")
}

pub(super) fn result(
    case: &str,
    device: &str,
    kind: &str,
    failure: Option<String>,
    observed: Value,
    expected: Value,
) -> Value {
    json!({
        "case": case, "device": device, "kind": kind,
        "ok": failure.is_none(), "message": failure.unwrap_or_default(),
        "observed": observed, "expected": expected,
    })
}

pub(super) fn evaluate(
    name: &str,
    spec: &MachineSpec,
    trace: &Trace,
    dir: &Path,
    declaration: &Value,
) -> Value {
    let kind = kind(declaration);
    let mut expected = declaration
        .as_object()
        .cloned()
        .map(Value::Object)
        .unwrap_or_else(|| json!({}));
    expected
        .as_object_mut()
        .expect("check parameters are an object")
        .remove("kind");
    let mut observed = json!({});
    let failure = Check {
        kind,
        declaration,
        trace,
    }
    .measure(name, spec, dir, &mut observed, &mut expected)
    .unwrap_or_else(Some);
    let mut result = result(name, &spec.device, kind, failure, observed, expected);
    if kind == "same-as" && result["expected"]["mode"] == "fingerprint" {
        result["reference"] = json!({ "declaredSha256": declaration["sha256"] });
    }
    result
}

struct Check<'a> {
    kind: &'a str,
    declaration: &'a Value,
    trace: &'a Trace,
}

impl Check<'_> {
    fn measure(
        &self,
        name: &str,
        spec: &MachineSpec,
        dir: &Path,
        observed: &mut Value,
        expected: &mut Value,
    ) -> Result<Option<String>, String> {
        let trace = self.trace;
        let c = self.declaration;
        let number = |key| self.number(key);
        let index = |key| self.index(key);
        let default = |key, default| c[key].as_f64().unwrap_or(default);
        let settings = || range(c, "blocks");
        let samples = || Ok::<_, String>(signal::slice(self.channel(), settings()?));
        Ok(match self.kind {
            "rms" => {
                let value = signal::rms(&samples()?);
                observed["rms"] = json!(value);
                self.bounds("RMS", value)
            }
            "peak" | "no-clip" => {
                let peak = signal::peak(&samples()?);
                observed["peak"] = json!(peak);
                if self.kind == "peak" {
                    self.bounds("peak", peak)
                } else {
                    let limit = default("limit", 1.0);
                    expected["limit"] = json!(limit);
                    (peak > limit).then(|| format!("peak {peak} clips at {limit}"))
                }
            }
            "dc" => {
                let x = samples()?;
                let dc = x.iter().map(|&v| f64::from(v)).sum::<f64>() / x.len() as f64;
                let max = number("max")?;
                observed["dc"] = json!(dc);
                (dc.abs() > max).then(|| format!("DC offset {dc} is beyond {max}"))
            }
            "finite" => {
                let first = samples()?
                    .into_iter()
                    .enumerate()
                    .find(|(_, v)| !v.is_finite());
                expected["finite"] = json!(true);
                *observed = match first {
                    Some((index, value)) => {
                        json!({"finite": false, "firstNonFinite": index, "value": value})
                    }
                    None => json!({"finite": true}),
                };
                first.map(|_| "a sample is not finite".into())
            }
            "silent-after" => {
                let block = index("block")?;
                let blocks = &trace.output[block.min(trace.output.len())..];
                let top = signal::peak(blocks.as_flattened());
                let max = default("max", 0.0);
                observed["peak"] = json!(top);
                expected["max"] = json!(max);
                (top > max)
                    .then(|| format!("the signal is not silent after block {block}: peak {top}"))
            }
            "decay-time" => {
                let db = number("db")?;
                let elapsed = signal::decay_time(&samples()?, db);
                observed["seconds"] = json!(elapsed);
                match elapsed {
                    Some(s) => self.bounds(&format!("decay to {db} dB takes (s)"), s),
                    None => Some(format!("the level never falls below {db} dB of its peak")),
                }
            }
            "pitch-hz" => self.pitch(&samples()?, observed, expected)?,
            "matches-table" => {
                let file = c["file"]
                    .as_str()
                    .ok_or("the check needs a reference file")?;
                let path = dir.join(file);
                let bytes = fs::read(&path).map_err(|err| format!("{}: {err}", path.display()))?;
                let want: Vec<_> = bytes
                    .chunks_exact(4)
                    .map(|word| {
                        f32::from_le_bytes(word.try_into().expect("four-byte float32 word"))
                    })
                    .collect();
                let got = samples()?;
                observed["samples"] = json!(got.len());
                expected["samples"] = json!(want.len());
                if got.len() != want.len() {
                    return Ok(Some(format!(
                        "the table has {} samples, the run {}",
                        want.len(),
                        got.len()
                    )));
                }
                let diff = signal::max_abs_diff(&got, &want);
                let atol = number("atol")?;
                observed["maxAbsDiff"] = json!(diff);
                if diff <= atol {
                    None
                } else {
                    Some(format!(
                        "the largest difference to {file} is {diff} (limit {atol})"
                    ))
                }
            }
            "same-as" => {
                return crate::fingerprint::evaluate(
                    dir,
                    &spec.module,
                    &spec.device,
                    name,
                    &samples()?,
                    expected,
                    observed,
                );
            }
            "instructions" => {
                let of = c["of"].as_str().unwrap_or("steady");
                let t = &trace.instructions;
                let blocks = match of {
                    "first" => &t[..t.len().min(1)],
                    "idle" => &t[t.len().saturating_sub(1)..],
                    _ => &t[t.len().min(1)..],
                };
                let worst = blocks.iter().max();
                observed["worstBlock"] = json!(worst);
                observed["blocks"] = json!(blocks.len());
                expected["of"] = json!(of);
                let max = number("max")?;
                worst
                    .filter(|&&worst| worst as f64 > max)
                    .map(|worst| format!("{worst} instructions in a block ({of}), limit {max}"))
            }
            "tone" => self.tone(&samples()?, observed)?,
            "tone-stable" => self.stable_tone(observed, expected)?,
            "cursor" => {
                let block = index("block")?;
                let ix = index("index")?;
                let raw = trace
                    .cursor
                    .get(block)
                    .and_then(|words| words.get(ix))
                    .copied()
                    .flatten();
                observed["word"] = json!(raw);
                let Some(raw) = raw else {
                    return Ok(Some(format!("no cursor word {ix} after block {block}")));
                };
                let word = if c["signed"] == true {
                    i64::from(raw as i32)
                } else {
                    i64::from(raw)
                };
                let tol = default("tol", 0.0);
                observed["word"] = json!(word);
                expected["tol"] = json!(tol);
                let want = number("equals")?;
                if (word as f64 - want).abs() <= tol {
                    None
                } else {
                    Some(format!(
                        "cursor word {ix} is {word}, wanted {want} (tolerance {tol})"
                    ))
                }
            }
            "voice-active" => {
                let block = index("block")?;
                let word = trace.active.get(block);
                let active = word.is_some_and(|word| word & 0xff != 0);
                *observed = json!({ "active": active, "word": word });
                expected["active"] = json!(true);
                (!active).then(|| format!("the voice is not active after block {block}"))
            }
            "tone-fit" => {
                let freq = number("freq")?;
                let first = settings()?.map_or(0.0, |[first, _]| first as f64 * BLOCK as f64);
                let amp = signal::fit_tone(&samples()?, freq, first);
                let want = number("amp")?;
                let tol = number("tol")?;
                observed["amplitude"] = json!(amp);
                if (amp - want).abs() <= tol {
                    None
                } else {
                    Some(format!(
                        "the fitted amplitude at {freq} Hz is {amp}, wanted {want} (tolerance {tol})"
                    ))
                }
            }
            "sample-at" => {
                let block = index("block")?;
                let ix = default("index", 0.0) as usize;
                let sample = trace
                    .output
                    .get(block)
                    .and_then(|row| row.get(ix))
                    .copied()
                    .map(f64::from);
                observed["sample"] = json!(sample);
                expected["index"] = json!(ix);
                let Some(sample) = sample else {
                    return Ok(Some(format!("block {block} has no sample {ix}")));
                };
                let max = number("max")?;
                if sample.abs() <= max {
                    None
                } else {
                    Some(format!(
                        "sample {ix} of block {block} is {sample}, limit {max}"
                    ))
                }
            }
            "differs" => {
                let a = signal::slice(&trace.output, settings()?);
                let b = signal::slice(&trace.output, range(c, "other")?);
                let diff = signal::max_abs_diff(&a, &b);
                observed["maxAbsDiff"] = json!(diff);
                expected["equal"] = json!(false);
                if diff > 0.0 {
                    None
                } else {
                    Some("the two block ranges are equal".into())
                }
            }
            "voice-ends" => {
                let at = trace.active.iter().position(|word| word & 0xff == 0);
                let word = at.map(|block| trace.active[block]);
                let after = default("after", 0.0);
                *observed = json!({ "endedAtBlock": at, "word": word });
                expected["after"] = json!(after);
                expected["noteOnMark"] = json!(0);
                let Some(at) = at else {
                    return Ok(Some("the voice never ended".into()));
                };
                if at as f64 <= after {
                    Some(format!("the voice ended already in block {at}"))
                } else {
                    let within = number("within")?;
                    if at as f64 > within {
                        Some(format!(
                            "the voice ended only in block {at} (limit {within})"
                        ))
                    } else {
                        (trace.active[at] & 0xff00 != 0)
                            .then(|| "the note-on mark is not cleared when the voice ends".into())
                    }
                }
            }
            kind => return Err(format!("unknown check kind \"{kind}\"")),
        })
    }

    fn number(&self, key: &str) -> Result<f64, String> {
        self.declaration[key]
            .as_f64()
            .ok_or_else(|| format!("the check needs a number \"{key}\""))
    }

    fn index(&self, key: &str) -> Result<usize, String> {
        self.declaration[key]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or_else(|| format!("the check needs a non-negative integer \"{key}\""))
    }

    fn channel(&self) -> &[[f32; BLOCK]] {
        if self.declaration["channel"] == "right" {
            &self.trace.right
        } else {
            &self.trace.output
        }
    }

    fn bounds(&self, label: &str, value: f64) -> Option<String> {
        if let Some(min) = self.declaration["min"].as_f64().filter(|&min| value < min) {
            return Some(format!("{label} {value} is below {min}"));
        }
        self.declaration["max"]
            .as_f64()
            .filter(|&max| value > max)
            .map(|max| format!("{label} {value} is above {max}"))
    }

    fn pitch(
        &self,
        samples: &[f32],
        observed: &mut Value,
        expected: &mut Value,
    ) -> Result<Option<String>, String> {
        let c = self.declaration;
        let want = match c["expect"].as_f64() {
            Some(hz) => hz,
            None => 440.0 * 2_f64.powf((self.number("note")? - 69.0) / 12.0),
        };
        let skip = (c["skip_periods"].as_f64().unwrap_or(0.0) * FS / want).floor() as i64;
        let limit = c["cents"].as_f64().unwrap_or(1.0);
        let method = c["method"].as_str().unwrap_or("crossings");
        expected["hz"] = json!(want);
        expected["cents"] = json!(limit);
        expected["method"] = json!(method);
        let y: Vec<_> = samples[relative_index(samples.len(), skip)..]
            .iter()
            .copied()
            .map(f64::from)
            .collect();
        let got = if method == "bandpass" {
            signal::pitch_bandpass(&y, want)?
        } else {
            signal::pitch_crossings(&y)?
        };
        let cents = 1200.0 * (got / want).log2();
        *observed = json!({ "hz": got, "cents": cents, "skippedSamples": skip });
        Ok(if cents.abs() < limit {
            None
        } else {
            Some(format!(
                "pitch {got} Hz is {cents:.3} cents from {want} Hz (limit {limit})"
            ))
        })
    }

    fn tone(&self, samples: &[f32], observed: &mut Value) -> Result<Option<String>, String> {
        let freq = self.number("freq")?;
        let skip = (self.declaration["skip_blocks"].as_f64().unwrap_or(0.0) * BLOCK as f64) as i64;
        let y = &samples[relative_index(samples.len(), skip)..];
        let (amp, _) = signal::project_tone(y, freq, 0.0);
        observed["amplitude"] = json!(amp);
        let want = self.number("amp")?;
        let tol = self.number("tol")?;
        if (amp - want).abs() > tol {
            return Ok(Some(format!(
                "the tone at {freq} Hz has amplitude {amp}, wanted {want} (tolerance {tol})"
            )));
        }
        if let Some(image_freq) = self.declaration["image_freq"].as_f64() {
            let (image, _) = signal::project_tone(y, image_freq, 0.0);
            let db = 20.0 * (amp / image).log10();
            observed["imageAmplitude"] = json!(image);
            observed["imageDbDown"] = json!(db);
            let min = self.number("image_db_min")?;
            if db < min {
                return Ok(Some(format!(
                    "the image at {image_freq} Hz is only {db:.1} dB down (wanted {min})"
                )));
            }
        }
        Ok(None)
    }

    fn stable_tone(
        &self,
        observed: &mut Value,
        expected: &mut Value,
    ) -> Result<Option<String>, String> {
        let c = self.declaration;
        let n = c["windows"].as_u64().unwrap_or(8) as usize;
        let len = c["window_blocks"].as_u64().unwrap_or(400) as usize;
        let x = self.channel().as_flattened();
        let total = self.channel().len();
        let freq = self.number("freq")?;
        if n < 2 {
            return Err("tone-stable needs at least two windows".into());
        }
        let (mut amps, mut phases) = (Vec::new(), Vec::new());
        for i in 0..n {
            let b0 =
                ((i as f64 * (total as f64 - len as f64)) / (n - 1) as f64 + 0.5).floor() as i64;
            let b1 = b0.saturating_add(len as i64);
            let from = relative_index(x.len(), b0.saturating_mul(BLOCK as i64));
            let end = relative_index(x.len(), b1.saturating_mul(BLOCK as i64));
            let (amp, phase) =
                signal::project_tone(&x[from..end.max(from)], freq, b0 as f64 * BLOCK as f64);
            amps.push(amp);
            phases.push(phase);
        }
        let spread = if amps.iter().any(|amp| amp.is_nan()) {
            f64::NAN
        } else {
            amps.iter().copied().fold(f64::NEG_INFINITY, f64::max)
                - amps.iter().copied().fold(f64::INFINITY, f64::min)
        };
        observed["amplitude"] = json!(amps[0]);
        observed["amplitudeSpread"] = json!(spread);
        expected["windows"] = json!(n);
        expected["window_blocks"] = json!(len);
        let limit = self.number("amp_spread")?;
        if spread >= limit {
            return Ok(Some(format!(
                "the amplitude moves by {spread} over the run (limit {limit})"
            )));
        }
        let want = self.number("amp")?;
        if (amps[0] - want).abs() >= self.number("tol")? {
            return Ok(Some(format!(
                "the tone has amplitude {}, wanted {want}",
                amps[0]
            )));
        }
        let drift = signal::phase_drift(&phases);
        observed["phaseDriftRadians"] = json!(drift);
        let limit = self.number("phase_drift")?;
        Ok(if drift < limit {
            None
        } else {
            Some(format!(
                "the phase drifts by {drift} rad over the run (limit {limit})"
            ))
        })
    }
}

fn range(c: &Value, name: &str) -> Result<Option<[i64; 2]>, String> {
    if c[name].is_null() {
        return Ok(None);
    }
    serde_json::from_value(c[name].clone())
        .map(Some)
        .map_err(|_| format!("the check needs a block interval \"{name}\""))
}

fn relative_index(len: usize, n: i64) -> usize {
    if n < 0 {
        len.saturating_sub(n.unsigned_abs() as usize)
    } else {
        len.min(n as usize)
    }
}

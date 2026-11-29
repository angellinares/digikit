//! Declarative sound checks on named stereo takes: target fixtures and USB captures use the vocabulary of the rig's checks.
//!
//! Stateless: a list of check specs and the takes in, one result per check out. Kinds of one signal (`finite`, `peak`, `no-clip`,
//! `tone`, `tone-stable`, `tone-fit`) run on the rig's implementation; `rms`, `dc`, `silent-after`, `decay-time`, `pitch-hz`,
//! `differs` and `band-change` are measured here. Kinds that need the rig's instrumentation are refused.

mod band_change;
mod measured;
mod signal;

use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

use crate::cases::evaluate_signal_check;

/// The only rate a take has.
pub const TAKE_RATE: u32 = 48_000;
/// Samples above this fraction of a take's peak start its signal under `onset = "auto"`.
const ONSET_FRACTION: f32 = 1e-3;

/// Kinds that only the rig can see (its instrumentation, state words, reference tables and pins).
const RIG_ONLY: &[&str] = &[
    "instructions",
    "state-word",
    "state-untouched-beyond",
    "cursor",
    "voice-active",
    "voice-ends",
    "sample-at",
    "description",
    "master-equals-input",
    "master-equals-scratch",
    "scales-input",
    "same-as",
    "matches-table",
];
const SUPPORTED: &[&str] = &[
    "rms",
    "peak",
    "dc",
    "no-clip",
    "finite",
    "decay-time",
    "pitch-hz",
    "tone",
    "tone-stable",
    "tone-fit",
    "differs",
    "silent-after",
    "band-change",
];
/// Kinds whose channel may be `both` (left and right samples interleaved).
const BOTH_CHANNELS: &[&str] = &["rms", "peak", "dc", "no-clip", "finite"];

/// A stereo capture: interleaved left and right float32 samples at 48 kHz.
pub struct Take {
    pcm: Vec<f32>,
}

impl Take {
    pub fn new(rate: u32, pcm: Vec<f32>) -> Result<Self, String> {
        if rate != TAKE_RATE {
            return Err(format!("a take is {TAKE_RATE} Hz, not {rate} Hz"));
        }
        if pcm.is_empty() || pcm.len() % 2 != 0 {
            return Err("a take is a nonempty stereo capture".into());
        }
        Ok(Self { pcm })
    }

    fn channel(&self, channel: &str) -> Vec<f32> {
        match channel {
            "right" => self.pcm.iter().skip(1).step_by(2).copied().collect(),
            "mid" => self
                .pcm
                .chunks_exact(2)
                .map(|f| (f[0] + f[1]) / 2.0)
                .collect(),
            "both" => self.pcm.clone(),
            _ => self.pcm.iter().step_by(2).copied().collect(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct CheckResult {
    pub pass: bool,
    pub evidence: Value,
    pub error: Option<String>,
}

/// Evaluate every check on the named takes. A check that cannot be evaluated fails with its reason.
pub fn check_takes(checks: &[Value], takes: &BTreeMap<String, Take>) -> Vec<CheckResult> {
    checks
        .iter()
        .map(|spec| match evaluate(spec, takes) {
            Ok((evidence, failure)) => CheckResult {
                pass: failure.is_none(),
                evidence,
                error: failure,
            },
            Err(error) => CheckResult {
                pass: false,
                evidence: json!({ "kind": spec["kind"] }),
                error: Some(error),
            },
        })
        .collect()
}

fn text<'a>(spec: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    spec.get(key).and_then(Value::as_str)
}

struct Signal {
    samples: Vec<f32>,
    onset: usize,
}

fn signal_of(
    takes: &BTreeMap<String, Take>,
    name: &str,
    channel: &str,
    auto: bool,
) -> Result<Signal, String> {
    let take = takes
        .get(name)
        .ok_or_else(|| format!("the \"{name}\" take is missing"))?;
    let mut samples = take.channel(channel);
    if !auto {
        return Ok(Signal { samples, onset: 0 });
    }
    let top = samples.iter().fold(0.0_f32, |top, v| top.max(v.abs()));
    if !(top > 1e-6) {
        return Err(format!("the \"{name}\" take is silent: no onset"));
    }
    let onset = samples
        .iter()
        .position(|v| v.abs() > top * ONSET_FRACTION)
        .unwrap_or(0);
    samples.drain(..onset);
    Ok(Signal { samples, onset })
}

fn evaluate(
    spec: &Value,
    takes: &BTreeMap<String, Take>,
) -> Result<(Value, Option<String>), String> {
    let mut spec = spec
        .as_object()
        .ok_or("a check is a table with a kind")?
        .clone();
    let kind = text(&spec, "kind")
        .ok_or("a check needs a kind")?
        .to_string();
    if RIG_ONLY.contains(&kind.as_str()) {
        return Err(format!(
            "the check kind \"{kind}\" needs the rig's instrumentation and cannot run on a take (a take supports: {})",
            SUPPORTED.join(", ")
        ));
    }
    if !SUPPORTED.contains(&kind.as_str()) {
        return Err(format!(
            "unknown check kind \"{kind}\" (a take supports: {})",
            SUPPORTED.join(", ")
        ));
    }
    let take_name = text(&spec, "take")
        .ok_or("a check on a take needs a \"take\"")?
        .to_string();
    let channel = text(&spec, "channel").unwrap_or("left").to_string();
    match channel.as_str() {
        "left" | "right" | "mid" => {}
        "both" if BOTH_CHANNELS.contains(&kind.as_str()) => {}
        _ => {
            return Err(format!(
                "channel \"{channel}\" is not available for {kind} (left, right, mid{})",
                if BOTH_CHANNELS.contains(&kind.as_str()) {
                    ", both"
                } else {
                    ""
                }
            ));
        }
    }
    let auto = match text(&spec, "onset").unwrap_or("capture") {
        "capture" => false,
        "auto" => true,
        other => return Err(format!("onset \"{other}\" is not capture or auto")),
    };
    let other = text(&spec, "other").map(str::to_string);
    let relative_to = text(&spec, "relative_to").map(str::to_string);
    // the frequency at which the reference take's tone is fitted (default: the checked `freq`, for a tone in both takes)
    let mut reference_freq = spec.get("reference_freq").cloned();
    let measured = reference_freq.as_ref().is_some_and(|v| v == "measured");
    let sideband = (
        spec.get("freq_offset_hz").cloned(),
        spec.get("reference_nominal").and_then(Value::as_f64),
        spec.get("search_hz").and_then(Value::as_f64),
    );
    for key in [
        "freq_offset_hz",
        "reference_nominal",
        "search_hz",
        "take",
        "channel",
        "onset",
        "other",
        "relative_to",
        "reference_freq",
        "action",
    ] {
        spec.remove(key);
    }

    let own = signal_of(takes, &take_name, &channel, auto)?;
    let mut evidence = Map::new();
    evidence.insert("kind".into(), json!(kind));
    evidence.insert("take".into(), json!(take_name));
    evidence.insert("onset_frame".into(), json!(own.onset));
    evidence.insert("frames".into(), json!(own.samples.len()));
    let other_signal = || -> Result<Signal, String> {
        let name = other
            .as_deref()
            .ok_or_else(|| format!("{kind} needs an \"other\" take"))?;
        signal_of(takes, name, &channel, auto)
    };

    let failure = match kind.as_str() {
        "band-change" => {
            band_change::check(&spec, &own.samples, &other_signal()?.samples, &mut evidence)?
        }
        "differs" | "rms" | "dc" | "silent-after" | "decay-time" | "pitch-hz" => {
            let other_samples = if kind == "differs" {
                other_signal()?.samples
            } else {
                Vec::new()
            };
            signal::check(&kind, &spec, &own.samples, &other_samples, &mut evidence)?
        }
        _ => {
            if kind == "tone-fit" {
                if let Some(name) = &relative_to {
                    // `amp` and `tol` are ratios to the fitted amplitude of the tone at `reference_freq` (default `freq`) in the reference take
                    let reference = signal_of(takes, name, &channel, auto)?;
                    if measured {
                        // the reference tone is found near `reference_nominal` (within `search_hz`, default 0.5) and the checked frequency is that plus `freq_offset_hz`: a clock offset between the source and the host moves both together
                        let nominal = sideband.1.ok_or(
                            "reference_freq \"measured\" needs a number \"reference_nominal\"",
                        )?;
                        let offset = sideband.0.as_ref().and_then(Value::as_f64).ok_or(
                            "reference_freq \"measured\" needs a number \"freq_offset_hz\"",
                        )?;
                        let window = signal::range(&spec, &reference.samples)?;
                        let hz = measured::tone_hz(window, nominal, sideband.2.unwrap_or(0.5))?;
                        evidence.insert("referenceHz".into(), json!(hz));
                        evidence.insert("referenceNominalHz".into(), json!(nominal));
                        reference_freq = Some(json!(hz));
                        spec.insert("freq".into(), json!(hz + offset));
                    }
                    let fit = json!({
                        "kind": "tone-fit",
                        "freq": reference_freq.as_ref().or(spec.get("freq")),
                        "amp": 0.0,
                        "tol": 1e9
                    });
                    let scale =
                        evaluate_signal_check(fit, &reference.samples)?["observed"]["amplitude"]
                            .as_f64()
                            .ok_or("the reference tone could not be fitted")?;
                    for key in ["amp", "tol"] {
                        let ratio = spec
                            .get(key)
                            .and_then(Value::as_f64)
                            .ok_or_else(|| format!("the check needs a number \"{key}\""))?;
                        spec.insert(key.into(), json!(ratio * scale));
                    }
                    evidence.insert("referenceAmplitude".into(), json!(scale));
                }
            }
            let result = evaluate_signal_check(Value::Object(spec.clone()), &own.samples)?;
            if let Some(observed) = result["observed"].as_object() {
                evidence.extend(observed.clone());
                if let (Some(scale), Some(amp)) = (
                    evidence.get("referenceAmplitude").and_then(Value::as_f64),
                    observed.get("amplitude").and_then(Value::as_f64),
                ) {
                    evidence.insert("ratio".into(), json!(amp / scale));
                }
            }
            (result["ok"] != json!(true)).then(|| {
                result["message"]
                    .as_str()
                    .unwrap_or("the check failed")
                    .to_string()
            })
        }
    };
    Ok((Value::Object(evidence), failure))
}

#[cfg(test)]
mod tests;

//! Measurements and report evidence for declarative effect cases.

mod tone;

use super::{Trace, input::read_f32};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;

const DEFAULT_POISON: u32 = 0x7fc00001;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Check {
    kind: CheckKind,
    blocks: Option<[i64; 2]>,
    #[serde(default)]
    channel: Channel,
    min: Option<f64>,
    max: Option<f64>,
    limit: Option<f64>,
    freq: Option<f64>,
    amp: Option<f64>,
    tol: Option<f64>,
    poison: Option<u32>,
    file: Option<String>,
    atol: Option<f64>,
    gain: Option<f64>,
    rel_peak: Option<f64>,
    skip_blocks: Option<i64>,
    image_freq: Option<f64>,
    image_db_min: Option<f64>,
    windows: Option<usize>,
    window_blocks: Option<usize>,
    amp_spread: Option<f64>,
    phase_drift: Option<f64>,
    words: Option<Vec<u32>>,
    index: Option<usize>,
    equals: Option<u32>,
    of: Option<String>,
    from_block: Option<usize>,
    #[serde(rename = "exact")]
    _exact: Option<bool>,
    #[serde(rename = "sha256")]
    _sha256: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum CheckKind {
    Finite,
    Peak,
    NoClip,
    MatchesTable,
    ScalesInput,
    SameAs,
    Instructions,
    Tone,
    ToneStable,
    ToneFit,
    Description,
    StateWord,
    StateUntouchedBeyond,
    MasterEqualsInput,
    MasterEqualsScratch,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Channel {
    #[default]
    Left,
    Right,
    Both,
}

pub(super) fn check_result(
    case: &str,
    kind: &str,
    failure: Option<String>,
    observed: Value,
    expected: Value,
) -> Value {
    json!({
        "case": case,
        "device": "fx",
        "kind": kind,
        "ok": failure.is_none(),
        "message": failure.unwrap_or_default(),
        "observed": observed,
        "expected": expected,
    })
}

impl Check {
    pub(super) fn name(&self) -> &'static str {
        match self.kind {
            CheckKind::Finite => "finite",
            CheckKind::Peak => "peak",
            CheckKind::NoClip => "no-clip",
            CheckKind::MatchesTable => "matches-table",
            CheckKind::ScalesInput => "scales-input",
            CheckKind::SameAs => "same-as",
            CheckKind::Instructions => "instructions",
            CheckKind::Tone => "tone",
            CheckKind::ToneStable => "tone-stable",
            CheckKind::ToneFit => "tone-fit",
            CheckKind::Description => "description",
            CheckKind::StateWord => "state-word",
            CheckKind::StateUntouchedBeyond => "state-untouched-beyond",
            CheckKind::MasterEqualsInput => "master-equals-input",
            CheckKind::MasterEqualsScratch => "master-equals-scratch",
        }
    }

    fn samples<'a>(
        &self,
        samples: &'a [[f32; 64]],
        range: Option<[i64; 2]>,
    ) -> impl Iterator<Item = f32> + 'a {
        let n = samples.len();
        let [first, end] = range
            .map(|pair| pair.map(|i| slice_index(i, n)))
            .unwrap_or([0, n]);
        let channel = match self.channel {
            Channel::Left => 0..32,
            Channel::Right => 32..64,
            Channel::Both => 0..64,
        };
        samples[first..end.max(first)]
            .iter()
            .flat_map(move |block| block[channel.clone()].iter().copied())
    }

    pub(super) fn evaluate(
        &self,
        name: &str,
        module: &str,
        trace: &Trace,
        fixture_dir: &Path,
        mut expected: Value,
    ) -> Value {
        expected
            .as_object_mut()
            .expect("the decoded check is a table")
            .remove("kind");
        let mut observed = json!({});
        let declared_sha = expected["sha256"].clone();
        let evaluation = if matches!(self.kind, CheckKind::SameAs) {
            let samples = self.samples(&trace.output, self.blocks).collect::<Vec<_>>();
            crate::fingerprint::evaluate(
                fixture_dir,
                module,
                "fx",
                name,
                &samples,
                &mut expected,
                &mut observed,
            )
        } else {
            self.measure(trace, fixture_dir, &mut observed, &mut expected)
        };
        let tolerant = expected["mode"] == "fingerprint";
        let mut result = check_result(
            name,
            self.name(),
            evaluation.unwrap_or_else(Some),
            observed,
            expected,
        );
        if tolerant {
            result["reference"] = json!({"declaredSha256": declared_sha});
        }
        result
    }

    fn measure(
        &self,
        trace: &Trace,
        fixture_dir: &Path,
        observed: &mut Value,
        expected: &mut Value,
    ) -> Result<Option<String>, String> {
        Ok(match self.kind {
            CheckKind::Finite => {
                expected["finite"] = json!(true);
                let first = self
                    .samples(&trace.output, self.blocks)
                    .enumerate()
                    .find(|(_, sample)| !sample.is_finite());
                *observed = match first {
                    Some((index, value)) => {
                        json!({"finite": false, "firstNonFinite": index, "value": value.to_string()})
                    }
                    None => json!({"finite": true}),
                };
                first.map(|_| "a sample is not finite".into())
            }
            CheckKind::Peak | CheckKind::NoClip => {
                let peak = self
                    .samples(&trace.output, self.blocks)
                    .map(f64::from)
                    .fold(0.0_f64, |top, sample| {
                        if top.is_nan() || sample.is_nan() {
                            f64::NAN
                        } else {
                            top.max(sample.abs())
                        }
                    });
                *observed = json!({ "peak": peak });
                if matches!(self.kind, CheckKind::NoClip) {
                    let limit = self.limit.unwrap_or(1.0);
                    expected["limit"] = json!(limit);
                    (peak > limit).then(|| format!("peak {peak} clips at {limit}"))
                } else if let Some(min) = self.min.filter(|&min| peak < min) {
                    Some(format!("peak {peak} is below {min}"))
                } else {
                    self.max
                        .filter(|&max| peak > max)
                        .map(|max| format!("peak {peak} is above {max}"))
                }
            }
            CheckKind::MatchesTable => {
                let file = self.file.as_deref().ok_or("the check needs a table file")?;
                let want = read_f32(fixture_dir, file)?;
                let got: Vec<_> = self.samples(&trace.output, self.blocks).collect();
                *observed = json!({ "samples": got.len() });
                expected["samples"] = json!(want.len());
                if got.len() != want.len() {
                    return Ok(Some(format!(
                        "the table has {} samples, the run {}",
                        want.len(),
                        got.len()
                    )));
                }
                let difference = got
                    .iter()
                    .zip(want)
                    .fold(0.0_f64, |top, (&actual, reference)| {
                        let delta = (f64::from(actual) - f64::from(reference)).abs();
                        if top.is_nan() || delta.is_nan() {
                            f64::NAN
                        } else {
                            top.max(delta)
                        }
                    });
                observed["maxAbsDiff"] = json!(difference);
                let atol = number(self.atol, "atol")?;
                if difference <= atol {
                    None
                } else {
                    Some(format!(
                        "the largest difference to {file} is {difference} (limit {atol})"
                    ))
                }
            }
            CheckKind::ScalesInput => {
                let gain = number(self.gain, "gain")?;
                let relative = self.rel_peak.unwrap_or(2_f64.powi(-20));
                let reference = self
                    .samples(&trace.input, self.blocks)
                    .map(|x| f64::from(x) * gain);
                let measured = self.samples(&trace.output, self.blocks);
                let (difference, peak) = measured.zip(reference).fold(
                    (0.0_f64, 0.0_f64),
                    |(error, peak), (value, reference)| {
                        (
                            error.max((f64::from(value) - reference).abs()),
                            peak.max(reference.abs()),
                        )
                    },
                );
                let bound = relative * peak;
                observed["referencePeak"] = json!(peak);
                observed["maxAbsDiff"] = json!(difference);
                expected["rel_peak"] = json!(relative);
                expected["maxAbsDiff"] = json!(bound);
                (difference > bound).then(|| format!("the output is not the input times {gain}: error {difference} is above {bound}"))
            }
            CheckKind::SameAs => unreachable!("PCM pins use the shared fixture evaluator"),
            CheckKind::Instructions => {
                let of = self.of.as_deref().unwrap_or("steady");
                let instructions = &trace.instructions;
                let blocks = match of {
                    "first" => &instructions[..instructions.len().min(1)],
                    "idle" => &instructions[instructions.len().saturating_sub(1)..],
                    _ => &instructions[instructions.len().min(1)..],
                };
                let worst_block = blocks.iter().max();
                let worst = worst_block.map_or(f64::NEG_INFINITY, |&n| n as f64);
                *observed = json!({ "worstBlock": worst_block, "blocks": blocks.len() });
                expected["of"] = json!(of);
                let max = number(self.max, "max")?;
                if worst <= max {
                    None
                } else {
                    Some(format!(
                        "{worst} instructions in a block ({of}), limit {max}"
                    ))
                }
            }
            CheckKind::Tone => self.tone(trace, observed)?,
            CheckKind::ToneStable => self.tone_stable(trace, observed, expected)?,
            CheckKind::ToneFit => self.tone_fit(trace, observed)?,
            CheckKind::Description => {
                let want = self
                    .words
                    .as_deref()
                    .ok_or("the check needs description words")?;
                let got = &trace.desc[..want.len().min(trace.desc.len())];
                *observed = json!({ "words": got });
                (got != want).then(|| {
                    format!(
                        "the description words are {}, wanted {}",
                        json!(got),
                        json!(want)
                    )
                })
            }
            CheckKind::StateWord => {
                let index = self.index.ok_or("the check needs a number \"index\"")?;
                let word = trace
                    .state
                    .as_ref()
                    .and_then(|state| state.get(index))
                    .copied();
                *observed = json!({ "word": word.flatten() });
                let want = self.equals.ok_or("the check needs a number \"equals\"")?;
                (word.flatten() != Some(want)).then(|| {
                    let actual = match word {
                        Some(Some(value)) => value.to_string(),
                        Some(None) => "null".into(),
                        None => "undefined".into(),
                    };
                    format!("state word {index} is {actual}, wanted {want}")
                })
            }
            CheckKind::StateUntouchedBeyond => {
                let poison = self.poison.unwrap_or(DEFAULT_POISON);
                expected["poison"] = json!(poison);
                let declared_words = trace.declared_words;
                let bad = trace
                    .state
                    .as_deref()
                    .unwrap_or_default()
                    .iter()
                    .copied()
                    .enumerate()
                    .skip(declared_words)
                    .find(|&(_, word)| word != Some(poison));
                *observed = json!({
                    "declaredWords": declared_words,
                    "firstChangedWord": bad.map(|(i, _)| i),
                    "value": bad.and_then(|(_, word)| word),
                });
                bad.map(|(i, _)| {
                    format!("state word {i} (declared size {declared_words} words) was written")
                })
            }
            CheckKind::MasterEqualsInput | CheckKind::MasterEqualsScratch => {
                let input = matches!(self.kind, CheckKind::MasterEqualsInput);
                let reference = if input { &trace.input } else { &trace.output };
                let from = self.from_block.unwrap_or(0);
                expected["from_block"] = json!(from);
                expected["equal"] = json!(true);
                let mismatch = trace
                    .master
                    .iter()
                    .zip(reference)
                    .enumerate()
                    .skip(from)
                    .find_map(|(block, (master, reference))| {
                        master
                            .iter()
                            .zip(reference)
                            .enumerate()
                            .find(|&(_, (a, b))| a != b)
                            .map(|(sample, (&a, &b))| (block, sample, a, b))
                    });
                if let Some((block, sample, master, reference)) = mismatch {
                    *observed = json!({ "equal": false, "block": block, "sample": sample, "master": master, "reference": reference });
                    Some(if input {
                        format!("the master differs from the input in block {block}")
                    } else {
                        format!(
                            "the master differs from the effect output in block {block} (observe = \"scratch\")"
                        )
                    })
                } else {
                    *observed = json!({ "equal": true });
                    None
                }
            }
        })
    }
}

fn number(value: Option<f64>, key: &str) -> Result<f64, String> {
    value.ok_or_else(|| format!("the check needs a number \"{key}\""))
}

fn slice_index(index: i64, length: usize) -> usize {
    if index < 0 {
        length.saturating_sub(index.unsigned_abs() as usize)
    } else {
        (index as usize).min(length)
    }
}

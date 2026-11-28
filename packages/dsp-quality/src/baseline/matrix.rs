//! The shared FX matrix and the inputs fed to each block.

use std::{f64::consts::TAU, num::NonZeroU32};

use serde::Deserialize;

use crate::py_random::PyRandom;

const PARAM_MAX: u32 = 0x7f00;
const PARAM_MID: u32 = (PARAM_MAX >> 1) & !0xff;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Matrix {
    signals: Signals,
    parameters: Parameters,
    modulation: Modulation,
    switching: Vec<Switching>,
    long: SignalRun,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Signals {
    inputs: Vec<Signal>,
    blocks: NonZeroU32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Parameters {
    inputs: Vec<Signal>,
    single_input: Signal,
    blocks: NonZeroU32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Modulation {
    input: Signal,
    blocks: NonZeroU32,
    seed: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Switching {
    input: Signal,
    blocks: NonZeroU32,
    interval: NonZeroU32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignalRun {
    input: Signal,
    blocks: NonZeroU32,
}

pub(super) struct Case {
    pub(super) group: &'static str,
    pub(super) name: String,
    pub(super) signal: Signal,
    pub(super) blocks: usize,
    pub(super) words: Words,
    pub(super) toggle: Option<NonZeroU32>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Signal {
    Silence,
    Dc,
    Square,
    Noise,
    Impulse,
    Sine,
    Ramp,
}

#[derive(Clone, Copy)]
pub(super) enum Words {
    All(u32),
    Single { index: usize, word: u32 },
    Random(u64),
    Square,
}

impl Matrix {
    pub(super) fn cases(&self, n_params: usize) -> Result<Vec<Case>, String> {
        if self.signals.inputs.is_empty()
            || self.parameters.inputs.is_empty()
            || self.switching.is_empty()
        {
            return Err(
                "FX baseline signals, parameter inputs and switching runs must be nonempty".into(),
            );
        }
        if self.modulation.seed >= 1 << 53 {
            return Err("FX baseline modulation seed must be a nonnegative safe integer".into());
        }
        let mut cases = Vec::new();
        let mut add = |group, name, signal, blocks: NonZeroU32, words, toggle| {
            cases.push(Case {
                group,
                name,
                signal,
                blocks: blocks.get() as usize,
                words,
                toggle,
            });
        };
        for &signal in &self.signals.inputs {
            add(
                "signals",
                signal.name().into(),
                signal,
                self.signals.blocks,
                Words::All(0),
                None,
            );
        }
        for (tag, word) in [("min", 0), ("max", PARAM_MAX), ("mid", PARAM_MID)] {
            for &signal in &self.parameters.inputs {
                add(
                    "params",
                    format!("all-{tag}/{}", signal.name()),
                    signal,
                    self.parameters.blocks,
                    Words::All(word),
                    None,
                );
            }
        }
        let signal = self.parameters.single_input;
        for index in 0..n_params {
            for (tag, word) in [("min", 0), ("max", PARAM_MAX)] {
                add(
                    "params",
                    format!("p{index}={tag}/{}", signal.name()),
                    signal,
                    self.parameters.blocks,
                    Words::Single { index, word },
                    None,
                );
            }
        }
        let signal = self.modulation.input;
        for (name, words) in [
            ("random-walk", Words::Random(self.modulation.seed)),
            ("square-every-block", Words::Square),
        ] {
            add(
                "modulation",
                format!("{name}/{}", signal.name()),
                signal,
                self.modulation.blocks,
                words,
                None,
            );
        }
        for run in &self.switching {
            add(
                "switching",
                format!("toggle-every-{}/{}", run.interval, run.input.name()),
                run.input,
                run.blocks,
                Words::All(PARAM_MID),
                Some(run.interval),
            );
        }
        let signal = self.long.input;
        add(
            "long",
            format!("long/{}", signal.name()),
            signal,
            self.long.blocks,
            Words::All(PARAM_MID),
            None,
        );
        Ok(cases)
    }
}

impl Words {
    pub(super) fn seed(self) -> Option<u64> {
        match self {
            Self::Random(seed) => Some(seed),
            _ => None,
        }
    }

    pub(super) fn settings(self) -> serde_json::Value {
        use serde_json::json;
        match self {
            Self::All(word) => json!({"kind": "all", "raw": word}),
            Self::Single { index, word } => {
                json!({"kind": "single", "index": index, "raw": word, "otherRaw": PARAM_MID})
            }
            Self::Random(seed) => json!({"kind": "random-walk", "seed": seed}),
            Self::Square => json!({"kind": "square-every-block"}),
        }
    }

    pub(super) fn raw(self, k: usize, index: usize, rng: &mut Option<PyRandom>) -> u32 {
        match self {
            Self::All(word) => word,
            Self::Single {
                index: target,
                word,
            } => {
                if index == target {
                    word
                } else {
                    PARAM_MID
                }
            }
            Self::Random(_) => rng
                .as_mut()
                .expect("random words have a seed")
                .rand_below(PARAM_MAX + 1),
            Self::Square => {
                if (k + index) % 2 == 0 {
                    0
                } else {
                    PARAM_MAX
                }
            }
        }
    }
}

pub(super) fn parameter_word(raw: u32, knob: Option<&[f32; 2]>) -> u32 {
    let Some(&[lo, hi]) = knob else {
        return raw;
    };
    // Match fxWord: the span and fraction round separately, then JS computes the
    // multiply and add in double precision before its outer Math.fround.
    let span = f64::from(hi - lo);
    let fraction = f64::from(raw as f32 / PARAM_MAX as f32);
    ((f64::from(lo) + span * fraction) as f32).to_bits()
}

impl Signal {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Silence => "silence",
            Self::Dc => "dc",
            Self::Square => "square",
            Self::Noise => "noise",
            Self::Impulse => "impulse",
            Self::Sine => "sine",
            Self::Ramp => "ramp",
        }
    }

    pub(super) fn block(self, k: usize, rng: &mut PyRandom) -> [f32; 64] {
        std::array::from_fn(|i| {
            let ch = i / 32;
            let n = k * 32 + i % 32;
            let sample = match self {
                Self::Silence => 0.0,
                Self::Dc => {
                    if ch == 0 {
                        0.5
                    } else {
                        -0.25
                    }
                }
                Self::Square => {
                    if (n / 5) % 2 == ch {
                        1.0
                    } else {
                        -1.0
                    }
                }
                Self::Noise => -1.0 + 2.0 * rng.random(),
                Self::Impulse => {
                    if (n == 0 && ch == 0) || (n == 16 && ch == 1) {
                        1.0
                    } else {
                        0.0
                    }
                }
                Self::Sine => 0.9 * (TAU * (220 + 110 * ch) as f64 * n as f64 / 48_000.0).sin(),
                Self::Ramp => ((n % 64) as f64 / 32.0 - 1.0) * if ch == 0 { 1.0 } else { -1.0 },
            };
            sample as f32
        })
    }
}

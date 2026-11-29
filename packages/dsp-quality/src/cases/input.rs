//! Input signals for effect cases.

use super::FS;
use crate::py_random::PyRandom;
use serde::Deserialize;
use std::{f64::consts::TAU, fs, path::Path};

#[derive(Default, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub(super) enum Input {
    #[default]
    Silence,
    Sine {
        freq: f64,
        #[serde(default = "half")]
        amp: f64,
    },
    SquareNoise {
        #[serde(default = "one")]
        amp: f64,
    },
    Table {
        file: String,
    },
    SinIndex,
}

impl Input {
    pub(super) fn read_table(&self, dir: &Path) -> Result<Option<Vec<f32>>, String> {
        match self {
            Self::Table { file } => read_f32(dir, file).map(Some),
            _ => Ok(None),
        }
    }

    pub(super) fn block(
        &self,
        k: usize,
        table: Option<&[f32]>,
        rng: &mut PyRandom,
    ) -> Result<[f32; 64], String> {
        let wave = |f: f64, i: usize| (TAU * f * (k * 32 + i) as f64 / FS).sin();
        Ok(match *self {
            Self::Silence => [0.0; 64],
            Self::Sine { freq, amp } => std::array::from_fn(|i| (amp * wave(freq, i % 32)) as f32),
            Self::SquareNoise { amp } => std::array::from_fn(|i| {
                let sign = if i < 32 {
                    let sample = wave(997.0, i);
                    if sample == 0.0 {
                        sample
                    } else {
                        sample.signum()
                    }
                } else {
                    rng.sign()
                };
                (amp * sign) as f32
            }),
            Self::Table { ref file } => table
                .and_then(|samples| samples.chunks_exact(64).nth(k))
                .map(|block| block.try_into().expect("a complete block has 64 samples"))
                .ok_or_else(|| format!("the input table {file} has no complete block {k}"))?,
            Self::SinIndex => std::array::from_fn(|i| (0.25 * ((k + i) as f64).sin()) as f32),
        })
    }
}

pub(super) fn read_f32(dir: &Path, file: &str) -> Result<Vec<f32>, String> {
    let path = dir.join(file);
    let bytes = fs::read(&path).map_err(|err| format!("{}: {err}", path.display()))?;
    Ok(bytes
        .chunks_exact(4)
        .map(|word| f32::from_le_bytes(word.try_into().expect("four-byte float32 word")))
        .collect())
}

fn half() -> f64 {
    0.5
}

fn one() -> f64 {
    1.0
}

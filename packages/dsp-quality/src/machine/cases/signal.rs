//! Numeric measurements for a 48 kHz machine voice.

use crate::spectrum::{fft, hann};
use std::f64::consts::TAU;

pub(super) const FS: f64 = 48_000.0;
pub(super) const BLOCK: usize = 32;

pub(super) fn slice(blocks: &[[f32; BLOCK]], range: Option<[i64; 2]>) -> Vec<f32> {
    let n = blocks.len();
    let index = |i: i64| {
        if i < 0 {
            n.saturating_sub(i.unsigned_abs() as usize)
        } else {
            (i as usize).min(n)
        }
    };
    let [first, end] = range.map_or([0, n], |range| range.map(index));
    blocks[first..end.max(first)]
        .iter()
        .flatten()
        .copied()
        .collect()
}

fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

pub(super) fn peak(samples: &[f32]) -> f64 {
    samples
        .iter()
        .fold(0.0, |top, &v| js_max(top, f64::from(v).abs()))
}

pub(super) fn rms(samples: &[f32]) -> f64 {
    (samples.iter().map(|&v| f64::from(v).powi(2)).sum::<f64>() / samples.len() as f64).sqrt()
}

pub(super) fn max_abs_diff(a: &[f32], b: &[f32]) -> f64 {
    if a.len() != b.len() {
        return f64::INFINITY;
    }
    a.iter().zip(b).fold(0.0, |top, (&a, &b)| {
        js_max(top, (f64::from(a) - f64::from(b)).abs())
    })
}

pub(super) fn decay_time(samples: &[f32], db: f64) -> Option<f64> {
    let envelope: Vec<_> = samples.chunks_exact(BLOCK).map(rms).collect();
    let top = (0..envelope.len()).fold(
        0,
        |top, i| {
            if envelope[i] > envelope[top] { i } else { top }
        },
    );
    let limit = *envelope.get(top)? * 10_f64.powf(db / 20.0);
    let after = envelope
        .iter()
        .enumerate()
        .skip(top)
        .rfind(|&(_, &v)| v >= limit)
        .map_or(top, |(i, _)| i + 1);
    (after < envelope.len()).then_some((after - top) as f64 * BLOCK as f64 / FS)
}

fn upward_crossings(x: &[f64]) -> Vec<f64> {
    x.windows(2)
        .enumerate()
        .filter(|(_, pair)| pair[0] < 0.0 && pair[1] >= 0.0)
        .map(|(i, pair)| i as f64 - pair[0] / (pair[1] - pair[0]))
        .collect()
}

pub(super) fn pitch_crossings(samples: &[f64]) -> Result<f64, String> {
    let t = upward_crossings(samples);
    if t.len() < 3 {
        return Err("fewer than two periods".into());
    }
    Ok(FS * (t.len() - 1) as f64 / (t[t.len() - 1] - t[0]))
}

pub(super) fn pitch_bandpass(samples: &[f64], guess: f64) -> Result<f64, String> {
    let n = samples.len();
    let windowed: Vec<_> = samples.iter().zip(hann(n)).map(|(&v, w)| v * w).collect();
    let (mut real, mut imag) = fft(&windowed, &vec![0.0; n], false);
    for k in 0..n {
        let hz = k.min(n - k) as f64 * FS / n as f64;
        if !(hz >= 0.7 * guess && hz <= 1.3 * guess) {
            real[k] = 0.0;
            imag[k] = 0.0;
        }
    }
    let (wave, _) = fft(&real, &imag, true);
    let trimmed: Vec<_> = wave[n / 10..n - n / 10]
        .iter()
        .map(|&v| v / n as f64)
        .collect();
    let t = upward_crossings(&trimmed);
    if t.len() < 3 {
        return Err("fewer than two periods in the band".into());
    }
    let mk = (t.len() - 1) as f64 / 2.0;
    let mt = t.iter().sum::<f64>() / t.len() as f64;
    let (mut num, mut den) = (0.0, 0.0);
    for (k, v) in t.into_iter().enumerate() {
        let index = k as f64 - mk;
        num += index * (v - mt);
        den += index * index;
    }
    Ok(FS / (num / den))
}

pub(super) fn fit_tone(samples: &[f32], freq: f64, first: f64) -> f64 {
    let w = TAU * freq / FS;
    let (mut ss, mut sc, mut cc, mut sy, mut cy) = (0.0, 0.0, 0.0, 0.0, 0.0);
    for (i, &v) in samples.iter().enumerate() {
        let phase = w * (first + i as f64);
        let s = phase.sin();
        let c = phase.cos();
        ss += s * s;
        sc += s * c;
        cc += c * c;
        sy += s * f64::from(v);
        cy += c * f64::from(v);
    }
    let det = ss * cc - sc * sc;
    ((sy * cc - cy * sc) / det).hypot((cy * ss - sy * sc) / det)
}

pub(super) fn project_tone(samples: &[f32], freq: f64, first: f64) -> (f64, f64) {
    let (mut re, mut im, mut ws) = (0.0, 0.0, 0.0);
    for (i, (&v, w)) in samples.iter().zip(hann(samples.len())).enumerate() {
        let phase = -TAU * freq * (first + i as f64) / FS;
        re += w * f64::from(v) * phase.cos();
        im += w * f64::from(v) * phase.sin();
        ws += w;
    }
    (2.0 * re.hypot(im) / ws, im.atan2(re))
}

pub(super) fn phase_drift(phases: &[f64]) -> f64 {
    let mut prev = phases[0];
    let (mut offset, mut worst) = (0.0, 0.0);
    for &phase in phases {
        let d = phase - prev;
        offset += d - TAU * (d / TAU + 0.5).floor();
        prev = phase;
        worst = js_max(worst, offset.abs());
    }
    worst
}

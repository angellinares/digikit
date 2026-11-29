use crate::{listening::RATE, spectrum::hann_power};

use super::{Fingerprint, Periodic, Pitch};

const FLOOR: f64 = -200.0;
pub(crate) const BANDS: usize = 64;
const BAND_LO: f64 = 40.0;
const BAND_HI: f64 = 22_000.0;

pub(super) fn measure(samples: &[f32]) -> Fingerprint {
    let wave_window = RATE as usize / 100;
    Fingerprint {
        rate: RATE,
        channels: 1,
        frames: samples.len(),
        onset: samples
            .iter()
            .position(|&x| f64::from(x).abs() > 1e-6)
            .map_or(-1, |index| index as i64),
        peak_db: rounded(db20(peak(samples)), 100.0),
        rms_window: wave_window,
        rms_db: samples
            .chunks_exact(wave_window)
            .map(|win| rounded(db20(rms(win)), 100.0))
            .collect(),
        band_hz: band_centers()
            .into_iter()
            .map(|hz| rounded(hz, 10.0))
            .collect(),
        band_db: band_levels(samples)
            .into_iter()
            .map(|db| rounded(db, 100.0))
            .collect(),
        periodic: periodic(samples),
        block: Some(32),
        block_rms: Some(
            samples
                .chunks_exact(32)
                .map(|win| {
                    let value = rms(win);
                    let scale = 10_f64.powf(5.0 - value.log10().floor());
                    if value > 0.0 {
                        rounded(value, scale)
                    } else {
                        0.0
                    }
                })
                .collect(),
        ),
        tolerance: Default::default(),
    }
}

/// Band powers of the Hann-windowed signal (zero padded to 65536 points) over the 64 log-spaced bands, in dB (floor -200), unrounded.
pub(crate) fn band_levels(samples: &[f32]) -> Vec<f64> {
    const SIZE: usize = 65_536;
    let ratio = (BAND_HI / BAND_LO).powf(1.0 / BANDS as f64);
    let (power, norm) = hann_power(&samples[..samples.len().min(SIZE)], SIZE);
    let norm = if norm > 0.0 { norm } else { 1.0 };
    let mut bands = [0.0; BANDS];
    for (k, p) in power.into_iter().enumerate().skip(1) {
        let f = k as f64 * f64::from(RATE) / SIZE as f64;
        if (BAND_LO..BAND_HI).contains(&f) {
            let i = ((f / BAND_LO).ln() / ratio.ln()).floor() as usize;
            bands[i.min(BANDS - 1)] += 2.0 * p / (norm * SIZE as f64);
        }
    }
    bands
        .into_iter()
        .map(|p| (10.0 * p.log10()).max(FLOOR))
        .collect()
}

/// The geometric centre of each band, Hz.
pub(crate) fn band_centers() -> Vec<f64> {
    let ratio = (BAND_HI / BAND_LO).powf(1.0 / BANDS as f64);
    (0..BANDS)
        .map(|i| BAND_LO * ratio.powf(i as f64 + 0.5))
        .collect()
}

fn periodic(samples: &[f32]) -> Option<Periodic> {
    let n = samples.len();
    if n < 2048 {
        return None;
    }
    let size = (8 * n).next_power_of_two();
    let (power, _) = hann_power(samples, size);
    let half = power.len();
    let lo = (20 * size).div_ceil(RATE as usize);
    let mut k = lo;
    for i in lo + 1..half {
        if power[i] > power[k] {
            k = i;
        }
    }
    if k <= 1 || k >= half - 1 || power[k] <= 0.0 {
        return None;
    }
    let a = (power[k - 1] + 1e-300).ln() * 0.5;
    let b = power[k].ln() * 0.5;
    let c = (power[k + 1] + 1e-300).ln() * 0.5;
    let offset = 0.5 * (a - c) / (a - 2.0 * b + c);
    let kf = k as f64 + if offset.is_finite() { offset } else { 0.0 };
    let hz = kf * f64::from(RATE) / size as f64;
    let guard = (3 * size).div_ceil(n);
    let band = |center: f64| {
        let center = center.round() as usize;
        &power[center.saturating_sub(guard).max(1)..=(center + guard).min(half - 1)]
    };
    let active = |h| (h as f64 * kf) < (half - guard) as f64;
    let tonal = (1..=6)
        .take_while(|&h| active(h))
        .map(|h| band(h as f64 * kf).iter().sum::<f64>())
        .sum::<f64>();
    if tonal / power[1..].iter().sum::<f64>() < 0.9 {
        return None;
    }
    let top = |center| super::max(band(center));
    let fund = top(kf);
    let harmonics_db = (2..=6)
        .map(|h| {
            if active(h) {
                rounded(10.0 * (top(h as f64 * kf).max(1e-30) / fund).log10(), 10.0)
            } else {
                FLOOR
            }
        })
        .collect();
    let crest = |wave| rounded(peak(wave) / rms(wave), 10_000.0);
    let tail = &samples[n / 2..];
    Some(Periodic {
        pitch: Pitch {
            hz: rounded(hz, 1000.0),
            midi: rounded(69.0 + 12.0 * (hz / 440.0).log2(), 1000.0),
        },
        crest: crest(samples),
        crest_settled: Some(if rms(tail) > 0.0 { crest(tail) } else { 0.0 }),
        harmonics_db,
    })
}

fn peak(samples: &[f32]) -> f64 {
    samples
        .iter()
        .map(|&v| f64::from(v).abs())
        .fold(0.0, f64::max)
}

fn rms(samples: &[f32]) -> f64 {
    (samples.iter().map(|&v| f64::from(v).powi(2)).sum::<f64>() / samples.len() as f64).sqrt()
}

pub(super) fn db20(amplitude: f64) -> f64 {
    (20.0 * amplitude.log10()).max(FLOOR)
}

fn rounded(v: f64, scale: f64) -> f64 {
    (v * scale).round() / scale
}

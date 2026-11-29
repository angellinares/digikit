//! Tone measurements used by effect checks.

use super::{Check, Trace, number, slice_index};
use crate::cases::FS;
use serde_json::{Value, json};
use std::f64::consts::TAU;

impl Check {
    pub(super) fn tone(
        &self,
        trace: &Trace,
        observed: &mut Value,
    ) -> Result<Option<String>, String> {
        let samples: Vec<_> = self.samples(&trace.output, self.blocks).collect();
        let skip = self.skip_blocks.unwrap_or(0).saturating_mul(32);
        let samples = &samples[slice_index(skip, samples.len())..];
        let freq = number(self.freq, "freq")?;
        // The initial skip moves the measurement window. Its phase origin stays at zero.
        let (amplitude, _) = project_tone(samples, freq, 0.0);
        *observed = json!({ "amplitude": amplitude });
        let want = number(self.amp, "amp")?;
        let tol = number(self.tol, "tol")?;
        if (amplitude - want).abs() > tol {
            return Ok(Some(format!(
                "the tone at {freq} Hz has amplitude {amplitude}, wanted {want} (tolerance {tol})"
            )));
        }
        if let Some(freq) = self.image_freq {
            let (image, _) = project_tone(samples, freq, 0.0);
            let db = 20.0 * (amplitude / image).log10();
            observed["imageAmplitude"] = json!(image);
            observed["imageDbDown"] = json!(db);
            let min = number(self.image_db_min, "image_db_min")?;
            if db < min {
                return Ok(Some(format!(
                    "the image at {freq} Hz is only {db:.1} dB down (wanted {min})"
                )));
            }
        }
        Ok(None)
    }

    pub(super) fn tone_stable(
        &self,
        trace: &Trace,
        observed: &mut Value,
        expected: &mut Value,
    ) -> Result<Option<String>, String> {
        let windows = self.windows.unwrap_or(8);
        let len = self.window_blocks.unwrap_or(400);
        let samples: Vec<_> = self.samples(&trace.output, None).collect();
        let total = (samples.len() / 32) as f64;
        let mut first_amp = f64::NAN;
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        let mut phases = Vec::new();
        for i in 0..windows {
            let block = js_round(i as f64 * (total - len as f64) / (windows as f64 - 1.0));
            let first = block * 32.0;
            let from = slice_index(first as i64, samples.len());
            let to = slice_index(((block + len as f64) * 32.0) as i64, samples.len());
            let (amp, phase) = project_tone(
                &samples[from..to.max(from)],
                number(self.freq, "freq")?,
                first,
            );
            if i == 0 {
                first_amp = amp;
                observed["amplitude"] = json!(amp);
            }
            if amp.is_nan() {
                lo = amp;
                hi = amp;
            } else if !lo.is_nan() {
                lo = lo.min(amp);
                hi = hi.max(amp);
            }
            phases.push(phase);
        }
        let spread = hi - lo;
        observed["amplitudeSpread"] = json!(spread);
        expected["windows"] = json!(windows);
        expected["window_blocks"] = json!(len);
        let spread_limit = number(self.amp_spread, "amp_spread")?;
        if spread >= spread_limit {
            return Ok(Some(format!(
                "the amplitude moves by {spread} over the run (limit {spread_limit})"
            )));
        }
        let want = number(self.amp, "amp")?;
        if (first_amp - want).abs() >= number(self.tol, "tol")? {
            return Ok(Some(format!(
                "the tone has amplitude {first_amp}, wanted {want}"
            )));
        }
        let drift = phase_drift(&phases);
        observed["phaseDriftRadians"] = json!(drift);
        let limit = number(self.phase_drift, "phase_drift")?;
        Ok(if drift < limit {
            None
        } else {
            Some(format!(
                "the phase drifts by {drift} rad over the run (limit {limit})"
            ))
        })
    }

    pub(super) fn tone_fit(
        &self,
        trace: &Trace,
        observed: &mut Value,
    ) -> Result<Option<String>, String> {
        let freq = number(self.freq, "freq")?;
        let first = self.blocks.map_or(0.0, |[first, _]| first as f64 * 32.0);
        let w = TAU * freq / FS;
        let (mut ss, mut sc, mut cc, mut sy, mut cy) = (0.0, 0.0, 0.0, 0.0, 0.0);
        for (i, v) in self
            .samples(&trace.output, self.blocks)
            .map(f64::from)
            .enumerate()
        {
            let phase = w * (first + i as f64);
            let s = phase.sin();
            let c = phase.cos();
            ss += s * s;
            sc += s * c;
            cc += c * c;
            sy += s * v;
            cy += c * v;
        }
        let det = ss * cc - sc * sc;
        let amp = ((sy * cc - cy * sc) / det).hypot((cy * ss - sy * sc) / det);
        *observed = json!({ "amplitude": amp });
        let want = number(self.amp, "amp")?;
        let tol = number(self.tol, "tol")?;
        Ok(if (amp - want).abs() <= tol {
            None
        } else {
            Some(format!(
                "the fitted amplitude at {freq} Hz is {amp}, wanted {want} (tolerance {tol})"
            ))
        })
    }
}

/// Hann-windowed projection at one exact frequency, with phase relative to the full signal.
fn project_tone(samples: &[f32], freq: f64, first: f64) -> (f64, f64) {
    let (mut re, mut im, mut weights) = (0.0, 0.0, 0.0);
    for (i, &sample) in samples.iter().enumerate() {
        let weight = if samples.len() == 1 {
            1.0
        } else {
            0.5 - 0.5 * (TAU * i as f64 / (samples.len() - 1) as f64).cos()
        };
        let angle = -TAU * freq * (first + i as f64) / FS;
        re += weight * f64::from(sample) * angle.cos();
        im += weight * f64::from(sample) * angle.sin();
        weights += weight;
    }
    (2.0 * re.hypot(im) / weights, im.atan2(re))
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn phase_drift(phases: &[f64]) -> f64 {
    let mut prev = phases.first().copied().unwrap_or(f64::NAN);
    let (mut offset, mut worst) = (0.0_f64, 0.0_f64);
    for &phase in phases {
        let delta = phase - prev;
        offset += delta - TAU * js_round(delta / TAU);
        prev = phase;
        if offset.is_nan() {
            return f64::NAN;
        }
        worst = worst.max(offset.abs());
    }
    worst
}

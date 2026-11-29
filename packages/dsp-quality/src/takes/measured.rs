//! The frequency of a steady tone in a take, for checks that sit at a fixed offset from it.

const FS: f64 = 48_000.0;

/// Hann-windowed DFT power of `x` at `hz`.
fn power(x: &[f32], hz: f64) -> f64 {
    let n = x.len() as f64;
    let w = std::f64::consts::TAU * hz / FS;
    let (mut re, mut im) = (0.0, 0.0);
    // rotate the phasor by recurrence in blocks, restarting from exact sin/cos to keep the error small
    for (b, chunk) in x.chunks(4096).enumerate() {
        let start = (b * 4096) as f64;
        let (mut c, mut s) = ((w * start).cos(), (w * start).sin());
        let (dc, ds) = (w.cos(), w.sin());
        for (i, &v) in chunk.iter().enumerate() {
            let t = start + i as f64;
            let hann = 0.5 - 0.5 * (std::f64::consts::TAU * t / n).cos();
            let v = f64::from(v) * hann;
            re += v * c;
            im += v * s;
            (c, s) = (c * dc - s * ds, s * dc + c * ds);
        }
    }
    re * re + im * im
}

/// The frequency of the strongest tone within `search_hz` of `nominal`.
pub(super) fn tone_hz(x: &[f32], nominal: f64, search_hz: f64) -> Result<f64, String> {
    if x.len() < 4800 {
        return Err("the reference take is too short to measure its tone".into());
    }
    // a Hann main lobe is 4 bins wide: scan at a quarter bin, then refine by golden section
    let step = FS / x.len() as f64 / 4.0;
    let steps = (search_hz / step).ceil() as i64;
    let (mut best, mut best_power) = (nominal, f64::MIN);
    for k in -steps..=steps {
        let hz = nominal + k as f64 * step;
        let p = power(x, hz);
        if p > best_power {
            (best, best_power) = (hz, p);
        }
    }
    if best_power <= 0.0 {
        return Err("the reference take has no tone near the nominal frequency".into());
    }
    let (mut lo, mut hi) = (best - step, best + step);
    let phi = 0.618_033_988_749_895;
    for _ in 0..30 {
        let (a, b) = (hi - phi * (hi - lo), lo + phi * (hi - lo));
        if power(x, a) > power(x, b) {
            hi = b;
        } else {
            lo = a;
        }
    }
    Ok((lo + hi) / 2.0)
}

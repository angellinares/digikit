//! Unscaled Fourier transforms used by the rig's spectral measurements.

use std::f64::consts::{PI, TAU};

pub(crate) fn hann(n: usize) -> Vec<f64> {
    (0..n)
        .map(|i| {
            if n < 2 {
                1.0
            } else {
                0.5 - 0.5 * (TAU * i as f64 / (n - 1) as f64).cos()
            }
        })
        .collect()
}

pub(crate) fn fft(real: &[f64], imag: &[f64], inverse: bool) -> (Vec<f64>, Vec<f64>) {
    let n = real.len();
    if n <= 1 || n.is_power_of_two() {
        return radix2(real.to_vec(), imag.to_vec(), inverse);
    }

    // Bluestein reduces arbitrary-length transforms to a power-of-two convolution.
    let size = (2 * n - 1).next_power_of_two();
    let sign = if inverse { 1.0 } else { -1.0 };
    let mut ar = vec![0.0; size];
    let mut ai = vec![0.0; size];
    let mut br = vec![0.0; size];
    let mut bi = vec![0.0; size];
    let chirp = (0..n)
        .map(|i| (sign * PI * ((i as u64 * i as u64) % (2 * n as u64)) as f64 / n as f64).sin_cos())
        .collect::<Vec<_>>();
    for (i, &(s, c)) in chirp.iter().enumerate() {
        ar[i] = real[i] * c - imag[i] * s;
        ai[i] = real[i] * s + imag[i] * c;
        br[i] = c;
        bi[i] = -s;
        if i != 0 {
            br[size - i] = c;
            bi[size - i] = -s;
        }
    }
    let (mut fr, mut fi) = radix2(ar, ai, false);
    let (gr, gi) = radix2(br, bi, false);
    for i in 0..size {
        (fr[i], fi[i]) = (fr[i] * gr[i] - fi[i] * gi[i], fr[i] * gi[i] + fi[i] * gr[i]);
    }
    let (mut r, mut im) = radix2(fr, fi, true);
    r.truncate(n);
    im.truncate(n);
    for (i, &(s, c)) in chirp.iter().enumerate() {
        let x = r[i] / size as f64;
        let y = im[i] / size as f64;
        (r[i], im[i]) = (x * c - y * s, x * s + y * c);
    }
    (r, im)
}

fn radix2(mut r: Vec<f64>, mut im: Vec<f64>, inverse: bool) -> (Vec<f64>, Vec<f64>) {
    let n = r.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n / 2;
        while j & bit != 0 {
            j ^= bit;
            bit /= 2;
        }
        j ^= bit;
        if i < j {
            r.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut width = 2;
    while width <= n {
        let angle = (if inverse { TAU } else { -TAU }) / width as f64;
        let (sin, cos) = angle.sin_cos();
        for start in (0..n).step_by(width) {
            let (mut cr, mut ci) = (1.0, 0.0);
            for u in start..start + width / 2 {
                let v = u + width / 2;
                let tr = r[v] * cr - im[v] * ci;
                let ti = r[v] * ci + im[v] * cr;
                (r[v], im[v]) = (r[u] - tr, im[u] - ti);
                r[u] += tr;
                im[u] += ti;
                (cr, ci) = (cr * cos - ci * sin, cr * sin + ci * cos);
            }
        }
        width *= 2;
    }
    (r, im)
}

pub(super) fn hann_power(samples: &[f32], size: usize) -> (Vec<f64>, f64) {
    let window = hann(samples.len());
    let norm = window.iter().map(|v| v * v).sum();
    let mut padded = vec![0.0; size];
    for ((sample, weight), out) in samples.iter().zip(window).zip(&mut padded) {
        *out = f64::from(*sample) * weight;
    }
    let (r, im) = radix2(padded, vec![0.0; size], false);
    let power = r[..size / 2]
        .iter()
        .zip(im)
        .map(|(r, i)| r * r + i * i)
        .collect();
    (power, norm)
}

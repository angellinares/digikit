use super::*;

const WINDOW: usize = 8192;
const WINDOWS: usize = 12;

fn noise() -> Vec<f32> {
    let mut state = 0x2545_f491_u32;
    (0..WINDOW * WINDOWS)
        .map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 8) as f32 / (1 << 23) as f32 - 1.0
        })
        .map(|v| v * 0.3)
        .collect()
}

/// Each window through a notch (RBJ biquad, Q = 2) at the frequency `at(window)` gives.
fn notched(x: &[f32], at: impl Fn(usize) -> f64) -> Vec<f32> {
    let mut out = Vec::with_capacity(x.len());
    for (w, chunk) in x.chunks(WINDOW).enumerate() {
        let omega = std::f64::consts::TAU * at(w) / 48_000.0;
        let alpha = omega.sin() / 4.0;
        let (b1, a0) = (-2.0 * omega.cos(), 1.0 + alpha);
        let (mut x1, mut x2, mut y1, mut y2) = (0.0, 0.0, 0.0, 0.0);
        for &v in chunk {
            let v = f64::from(v);
            let y = (v + b1 * x1 + x2 - b1 * y1 - (1.0 - alpha) * y2) / a0;
            (x2, x1, y2, y1) = (x1, v, y1, y);
            out.push(y as f32);
        }
    }
    out
}

fn stereo(x: &[f32]) -> Take {
    Take::new(TAKE_RATE, x.iter().flat_map(|&v| [v, v]).collect()).unwrap()
}

fn change(wet: &[f32], dry: &[f32]) -> Value {
    let takes = BTreeMap::from([
        ("wet".to_string(), stereo(wet)),
        ("dry".to_string(), stereo(dry)),
    ]);
    let spec = json!({"take": "wet", "other": "dry", "kind": "band-change", "min_abs_level_delta_db": 0.0});
    let [result] = <[CheckResult; 1]>::try_from(check_takes(&[spec], &takes)).unwrap();
    assert!(result.pass, "{:?}", result.error);
    result.evidence
}

#[test]
fn identical_takes_do_not_change() {
    let dry = noise();
    let e = change(&dry, &dry);
    for key in ["level_delta_db", "spectral_change_db", "time_variation_db"] {
        assert!(e[key].as_f64().unwrap().abs() < 1e-6, "{key}: {e}");
    }
}

#[test]
fn a_gain_shows_as_level_only() {
    let dry = noise();
    let wet: Vec<f32> = dry.iter().map(|v| v * 2.0).collect();
    let e = change(&wet, &dry);
    assert!(
        (e["level_delta_db"].as_f64().unwrap() - 6.021).abs() < 0.01,
        "{e}"
    );
    assert!(e["spectral_change_db"].as_f64().unwrap() < 0.01, "{e}");
    assert!(e["time_variation_db"].as_f64().unwrap() < 0.01, "{e}");
}

#[test]
fn a_moving_notch_varies_in_time_more_than_a_static_one() {
    let dry = noise();
    let fixed = change(&notched(&dry, |_| 2000.0), &dry);
    let swept = change(&notched(&dry, |w| 400.0 * 1.35_f64.powi(w as i32)), &dry);
    let (fixed, swept) = (
        fixed["time_variation_db"].as_f64().unwrap(),
        swept["time_variation_db"].as_f64().unwrap(),
    );
    assert!(
        fixed < 1.0 && swept > fixed + 4.0,
        "static {fixed} dB, swept {swept} dB"
    );
}

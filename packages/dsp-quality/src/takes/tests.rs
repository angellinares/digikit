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

#[test]
fn a_sideband_is_a_ratio_to_the_dry_tone_at_the_reference_frequency() {
    // dry: 1 kHz at 0.5; wet: the same tone and a sideband 0.1 Hz above at 0.25, over a whole turn (10 s)
    let tone = |a: f64, hz: f64| {
        (0..480_000)
            .map(move |i| (a * (std::f64::consts::TAU * hz * i as f64 / 48_000.0).sin()) as f32)
    };
    let dry: Vec<f32> = tone(0.5, 1000.0).collect();
    let wet: Vec<f32> = tone(0.5, 1000.0)
        .zip(tone(0.25, 1000.1))
        .map(|(a, b)| a + b)
        .collect();
    let takes = BTreeMap::from([
        ("wet".to_string(), stereo(&wet)),
        ("dry".to_string(), stereo(&dry)),
    ]);
    let sideband = |reference: Option<f64>| {
        let mut spec = json!({"take": "wet", "kind": "tone-fit", "relative_to": "dry", "freq": 1000.1, "amp": 0.5, "tol": 0.02});
        if let Some(hz) = reference {
            spec["reference_freq"] = json!(hz);
        }
        check_takes(&[spec], &takes).remove(0)
    };
    assert!(sideband(Some(1000.0)).pass);
    // fitted at its own frequency the dry take has no tone to compare with
    assert!(!sideband(None).pass);
}

#[test]
fn a_sideband_sits_at_the_measured_tone_when_the_source_clock_is_off() {
    // the source runs 50 ppm fast: dry 1 kHz becomes 1000.05 Hz; wet is the same tone with no sideband 0.1 Hz above it
    let tone = |a: f64, hz: f64| {
        (0..480_000)
            .map(move |i| (a * (std::f64::consts::TAU * hz * i as f64 / 48_000.0).sin()) as f32)
    };
    let dry: Vec<f32> = tone(0.5, 1000.05).collect();
    let wet: Vec<f32> = tone(0.5, 1000.05).collect();
    let takes = BTreeMap::from([
        ("wet".to_string(), stereo(&wet)),
        ("dry".to_string(), stereo(&dry)),
    ]);
    let run = |spec: Value| check_takes(&[spec], &takes).remove(0);
    let base =
        json!({"take": "wet", "kind": "tone-fit", "relative_to": "dry", "amp": 0.0, "tol": 0.05});
    let mut nominal = base.clone();
    nominal["freq"] = json!(1000.1);
    nominal["reference_freq"] = json!(1000.0);
    assert!(!run(nominal).pass, "the nominal fit leaks the direct tone");
    let mut measured = base;
    measured["reference_freq"] = json!("measured");
    measured["reference_nominal"] = json!(1000.0);
    measured["freq_offset_hz"] = json!(0.1);
    let result = run(measured);
    assert!(result.pass, "{:?} {}", result.error, result.evidence);
    let hz = result.evidence["referenceHz"].as_f64().unwrap();
    assert!((hz - 1000.05).abs() < 0.002, "{hz}");
}

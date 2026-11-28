use std::path::Path;

use serde_json::json;

use super::{html, markdown};

#[test]
fn renders_observed_and_expected_and_escapes_report_text() {
    let report = json!({
        "module": "test/<script>alert(1)</script>",
        "outcome": "fail", "sampleRate": 48000,
        "files": [{"file": "tests/rig/range.toml", "cases": [{
            "case": "range", "device": "dt2", "tap": "fx-scratch", "status": "fail",
            "checks": [{"kind": "rms", "ok": false, "observed": 0.75, "expected": 0.6}],
        }]}],
    });

    let page = html(&report, Path::new("."));
    assert!(page.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!page.contains("<script>alert(1)</script>"));
    assert!(page.contains("<dt>Observed</dt><dd><code>0.75</code></dd>"));
    assert!(page.contains("<dt>Expected</dt><dd><code>0.6</code></dd>"));

    let document = markdown(&report);
    assert!(document.contains("**FAIL** · rms"));
    assert!(document.contains("Observed <code>0.75</code>. Expected <code>0.6</code>."));
    assert!(!document.contains("<script>alert(1)</script>"));
}

#[test]
fn links_both_wavs_and_excludes_invalid_media_targets() {
    let baseline = format!("quality-media/audio-{}.wav", "1".repeat(64));
    let candidate = format!("quality-media/audio-{}.wav", "2".repeat(64));
    let malicious = "quality-media/../x\" onerror=\"alert(1).png";
    let report = json!({"comparisons": [{
        "file": "javascript:alert(1)",
        "baseline": { "file": "Dry <take>", "wav": baseline },
        "candidate": { "file": "Wet", "wav": candidate },
        "plots": [malicious],
    }]});

    let page = html(&report, Path::new("."));
    assert!(page.contains("Dry &lt;take&gt;"));
    assert!(page.contains(&format!("src=\"./{baseline}\"></audio>")));
    assert!(page.contains(&format!("src=\"./{candidate}\" hidden></audio>")));
    assert!(!page.contains("javascript:alert(1)"));
    assert!(!page.contains(malicious));
    let document = markdown(&report);
    assert!(document.contains(&format!("[WAV]({baseline})")));
    assert!(document.contains(&format!("[WAV]({candidate})")));
    assert!(!document.contains(malicious));
}

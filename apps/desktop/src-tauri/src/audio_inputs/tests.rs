use super::inputs_in;

fn ready_dir(name: &str, files: &[&str]) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("digi-audio-inputs-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for file in files {
        std::fs::write(dir.join(file), b"x").unwrap();
    }
    dir
}

const ALL: [&str; 3] = [
    "digi-audio-dn2-image.bin",
    "digi-audio-m5.snap.dsp",
    "digi-audio-m5.snap",
];

#[test]
fn a_missing_file_names_the_ready_command() {
    let dir = ready_dir("missing", &ALL[..2]);
    let error = inputs_in(&dir, "dn2", "aa").unwrap_err();
    assert!(error.contains("mise run emu:ready -- dn2"), "{error}");
}

#[test]
fn source_json_for_another_firmware_is_refused_and_a_match_or_absence_is_used() {
    let dir = ready_dir("source", &ALL);
    assert!(inputs_in(&dir, "dn2", "aa").is_ok(), "no SOURCE.json");
    std::fs::write(dir.join("SOURCE.json"), br#"{"syx_sha256":"bb"}"#).unwrap();
    let error = inputs_in(&dir, "dn2", "aa").unwrap_err();
    assert!(error.contains("another firmware"), "{error}");
    std::fs::write(dir.join("SOURCE.json"), br#"{"syx_sha256":"aa"}"#).unwrap();
    assert!(inputs_in(&dir, "dn2", "aa").is_ok());
}

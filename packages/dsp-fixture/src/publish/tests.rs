use super::*;

fn reserved() -> Reservation {
    Reservation {
        folder: PathBuf::new(),
        module: "acme/gain".into(),
        device: "dev-a".into(),
    }
}

#[test]
fn take_names_are_short_lowercase_words() {
    assert!(valid_take_name("dry"));
    assert!(valid_take_name("wet-2"));
    assert!(!valid_take_name(""));
    assert!(!valid_take_name("2wet"));
    assert!(!valid_take_name("../wet"));
    assert!(!valid_take_name("Wet"));
    assert!(!valid_take_name(&"a".repeat(33)));
}

#[test]
fn wav_is_a_float_stereo_file() {
    let wav = wav_float32(&[0; 16], 2, 48_000);
    assert_eq!(&wav[..4], b"RIFF");
    assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()), 36 + 16);
    assert_eq!(u16::from_le_bytes(wav[20..22].try_into().unwrap()), 3);
    assert_eq!(u16::from_le_bytes(wav[22..24].try_into().unwrap()), 2);
    assert_eq!(u32::from_le_bytes(wav[28..32].try_into().unwrap()), 384_000);
    assert_eq!(wav.len(), 44 + 16);
}

#[test]
fn report_must_belong_to_the_fixture() {
    let good = br#"{"schema":"dk.target-test/1","module":"acme/gain","target":{"device":"dev-a"}}"#;
    assert!(check_report(good, &reserved()).is_ok());
    let other =
        br#"{"schema":"dk.target-test/1","module":"acme/other","target":{"device":"dev-a"}}"#;
    assert!(check_report(other, &reserved()).is_err());
    let device =
        br#"{"schema":"dk.target-test/1","module":"acme/gain","target":{"device":"dev-b"}}"#;
    assert!(check_report(device, &reserved()).is_err());
    assert!(check_report(b"{", &reserved()).is_err());
}

#[test]
fn a_reserved_run_publishes_without_a_fixture() {
    let root = tempfile::tempdir().unwrap();
    for dir in ["ports", "modules"] {
        fs::create_dir(root.path().join(dir)).unwrap();
    }
    let fixtures = Fixtures::with_root(Some(root.path().to_path_buf()));
    let info = fixtures
        .reserve_run("acme/gain".into(), "dev-a".into())
        .unwrap();
    let pcm = [0u8; 16];
    fixtures
        .publish_take(&info.run, "dry", "48000", &pcm)
        .unwrap();
    assert!(info.folder.join("dry.wav").is_file());
    let report =
        br#"{"schema":"dk.target-test/1","module":"acme/other","target":{"device":"dev-a"}}"#;
    assert!(fixtures.publish_report(&info.run, report).is_err());
    assert!(
        fixtures
            .publish_take("dsp-target-none", "dry", "48000", &pcm)
            .is_err()
    );
}

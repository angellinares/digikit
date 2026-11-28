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

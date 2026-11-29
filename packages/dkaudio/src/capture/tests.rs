use super::*;

#[test]
fn take_duration_and_xruns_validate_the_audio_window() {
    let expected = Duration::from_millis(1800);
    assert!(!incomplete(85_440, expected, 0));
    assert!(incomplete(75_840, expected, 0));
    assert!(incomplete(85_440, expected, 1));
}

#[test]
fn sink_captures_the_first_pair_unmodified_and_signals_readiness_on_the_first_frame() {
    let recorder = Recorder::new();
    let (tx, rx) = mpsc::sync_channel(1);
    let mut sink = recorder.sink(tx);
    sink.write::<f32>(&[], 3);
    assert_eq!(rx.try_recv(), Err(mpsc::TryRecvError::Empty));
    sink.write(&[0.5_f32, -0.5, 1.0, 0.25, -0.25, 1.0], 3);
    assert_eq!(rx.try_recv(), Ok(()));
    assert_eq!(
        recorder.pcm.lock().unwrap().samples,
        [0.5, -0.5, 0.25, -0.25]
    );
}

#[test]
fn finish_bytes_returns_interleaved_stereo_f32le() {
    let recorder = Recorder::new();
    let (tx, _) = mpsc::sync_channel(1);
    let mut sink = recorder.sink(tx);
    sink.write(&[0.5_f32, -0.25, 1.0].repeat(RATE as usize), 3);
    drop(sink);

    let pcm = recorder.finish_bytes(Duration::from_secs(1)).unwrap();
    assert_eq!(pcm.len(), RATE as usize * 8);
    let first_frame = [0x00, 0x00, 0x00, 0x3f, 0x00, 0x00, 0x80, 0xbe];
    assert_eq!(&pcm[..8], &first_frame);
    assert_eq!(&pcm[pcm.len() - 8..], &first_frame);
}

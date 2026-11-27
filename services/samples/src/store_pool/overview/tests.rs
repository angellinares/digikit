use super::Overview;

#[test]
fn chunks_share_bins_and_new_generations_invalidate_the_old_overview() {
    let mut wave = Overview::new();
    wave.begin(1, 1024);
    wave.feed(0, &[1], 1);
    wave.feed(1, &[-256], 1);
    wave.feed(2, &[-12], 1);
    let bins = wave.bins(1).unwrap();
    assert_eq!(bins.len(), 512);
    assert_eq!(&bins[..3], &[[-256, 1], [-12, 0], [0, 0]]);

    wave.begin(2, 2);
    assert!(wave.bins(1).is_none());
    assert_eq!(wave.bins(2).unwrap(), &[[0, 0]; 2]);
}

#[test]
fn both_channels_of_a_stereo_frame_count() {
    let mut wave = Overview::new();
    wave.begin(1, 2);
    wave.feed(0, &[100, -300, -5, 7], 2);
    assert_eq!(wave.bins(1).unwrap(), &[[-300, 100], [-5, 7]]);
}

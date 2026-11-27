use super::Overview;

#[test]
fn chunks_share_bins_and_new_generations_invalidate_the_old_overview() {
    let mut wave = Overview::new();
    wave.begin(1, 1024);
    wave.feed(0, &1i16.to_be_bytes());
    wave.feed(1, &(-256i16).to_be_bytes());
    wave.feed(2, &(-12i16).to_be_bytes());
    let bins = wave.bins(1).unwrap();
    assert_eq!(bins.len(), 512);
    assert_eq!(&bins[..3], &[[-256, 1], [-12, 0], [0, 0]]);

    wave.begin(2, 2);
    assert!(wave.bins(1).is_none());
    assert_eq!(wave.bins(2).unwrap(), &[[0, 0]; 2]);
}

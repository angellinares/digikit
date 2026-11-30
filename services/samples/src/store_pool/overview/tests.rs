use super::{Overview, Overviews};

#[test]
fn chunks_share_bins_and_new_generations_invalidate_the_old_overview() {
    let mut wave = Overview::new();
    wave.begin(2, 1, 1024);
    wave.feed(0, &[1], 1);
    wave.feed(1, &[-256], 1);
    wave.feed(2, &[-12], 1);
    assert!(wave.bins(2, 1).is_none(), "not complete yet");
    wave.finish();
    let bins = wave.bins(2, 1).unwrap();
    assert_eq!(bins.len(), 512);
    assert_eq!(&bins[..3], &[[-256, 1], [-12, 0], [0, 0]]);
    assert!(wave.bins(3, 1).is_none(), "another entry");

    wave.begin(2, 2, 2);
    wave.finish();
    assert!(wave.bins(2, 1).is_none());
    assert_eq!(wave.bins(2, 2).unwrap(), &[[0, 0]; 2]);
}

#[test]
fn both_channels_of_a_stereo_frame_count() {
    let mut wave = Overview::new();
    wave.begin(0, 1, 2);
    wave.feed(0, &[100, -300, -5, 7], 2);
    wave.finish();
    assert_eq!(wave.bins(0, 1).unwrap(), &[[-300, 100], [-5, 7]]);
}

#[test]
fn a_view_of_another_entry_leaves_one_want_for_the_next_tick() {
    let mut all = Overviews::new();
    all.client(1).begin(3, 7, 4);
    all.client(1).finish();
    assert!(all.bins(1, 3, 7).is_some());
    assert_eq!(all.take_want(), None);

    assert!(all.bins(1, 0, 5).is_none());
    assert!(
        all.bins(1, 2, 9).is_none(),
        "the newer ask replaces the want"
    );
    assert_eq!(all.take_want(), Some((1, 2, 9)));
    assert_eq!(all.take_want(), None, "taken");

    // a want that the overview has met meanwhile is dropped
    assert!(all.bins(1, 2, 9).is_none());
    all.client(1).begin(2, 9, 4);
    all.client(1).finish();
    assert_eq!(all.take_want(), None);
}

use super::fold_stereo;
use std::vec::Vec;

#[test]
fn mono_fold_uses_both_channels_and_does_not_clip_or_mutate_the_file() {
    let input = [
        [i16::MAX, i16::MAX],
        [i16::MIN, i16::MIN],
        [8000, -2000],
        [0, -8000],
        [17000, -17000],
    ];
    let stereo: Vec<u8> = input
        .into_iter()
        .flatten()
        .flat_map(i16::to_be_bytes)
        .collect();
    let before = stereo.clone();
    let mut mono = [0; 10];
    fold_stereo(&stereo, &mut mono);
    let result: Vec<i16> = mono
        .chunks_exact(2)
        .map(|p| i16::from_be_bytes([p[0], p[1]]))
        .collect();
    assert_eq!(result, [i16::MAX, i16::MIN, 3000, -4000, 0]);
    assert_eq!(stereo, before);
}

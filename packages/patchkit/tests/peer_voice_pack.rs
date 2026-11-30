//! The compiled `test/sine` voice packs with its machine key and target. Needs the m68k toolchain, so it runs in `rust-tests-integration`.
use patchkit::module::{LibrarySource, selected_library};
use patchkit::pack::{PackOptions, pack_module};
use patchkit::peer_voice;

#[test]
fn a_compiled_fixture_packs_with_its_machine_key_and_target() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    if !patchkit::build::toolchain::Env::new(&root).m68k_or_skip() {
        return;
    }
    let ids = ["test/sine".into()];
    let lib = selected_library(&root, &LibrarySource::default(), false, &ids, &ids).unwrap();
    let id = &ids[0];
    let target = &lib
        .get(id)
        .unwrap()
        .manifest
        .object
        .iter()
        .find(|r| r.place == peer_voice::PLACE)
        .unwrap()
        .devices[0];
    let packed = pack_module(
        &lib,
        id,
        &PackOptions {
            device: Some(target.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let (header, code) = peer_voice::Header::parse(&packed.dkm.dsp).unwrap();
    assert_eq!(
        header.device,
        patchkit::register::device_id(target).unwrap()
    );
    assert_eq!(
        header.machine_key,
        patchkit::register::machine_key(id, "sine")
    );
    assert_eq!(header.contract & 0xff, dkneeds::machine::DK_MACHINE_V1);
    assert_eq!(header.n_params, 0);
    assert_eq!(header.voices, 8);
    assert!(header.state_bytes >= header.state_clear_bytes && header.state_bytes % 4 == 0);
    assert_eq!(code.len(), header.code_bytes as usize);
    assert_ne!(header.note_on, header.render);
}

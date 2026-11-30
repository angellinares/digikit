//! The default emulator image supplies both peer tables the packed samples service needs.
use patchkit::{apply, module::Library, pack, port::Registry};
use std::path::Path;

#[test]
fn the_peer_samples_artifacts_agree_on_the_emulator_backing() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let target = patchkit::devdata::all()
        .iter()
        .find(|dev| dev.identity.capabilities.dsp == "peer")
        .expect("a peer audio target");
    let registry = Registry::from_dir(&root.join("ports")).unwrap();
    // the stock image of the target's port (the hash identifies it, not the file name)
    let raw = std::fs::read_dir(root.join("firmware"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| std::fs::read(e.path()).ok())
        .find(|bytes| {
            let sha = patchkit::error::sha256_hex(bytes);
            registry
                .ports
                .iter()
                .any(|p| p.port.device == target.short && p.port.syx_sha256 == sha)
        });
    let Some(raw) = raw else {
        return;
    };
    let Some(lib) = Library::scan_repo_or_skip(&root) else {
        return;
    };
    let packed = pack::pack_module(
        &lib,
        "core/services/samples",
        &pack::PackOptions {
            device: Some(target.short.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let bytes = &packed.bytes;
    let word = |at| u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
    let start = word(dkneeds::H_REG_OFF as usize);
    let size = word(dkneeds::H_REG_SIZE as usize);
    let keys = dkneeds::keys::Keys::parse(&bytes[start..start + size]).unwrap();
    let device_id = target.digikit_id.unwrap();
    assert!(
        keys.slots()
            .all(|slot| !dkneeds::keys::slot_for_device(slot.flags, device_id))
    );

    for (set, has_peer) in [("device-peer", false), ("emulator", true), ("device", true)] {
        let (modules, _) = lib.with_requires(&target.patch_sets[set]).unwrap();
        let image = apply::apply(&raw, &registry, &lib, &modules).unwrap();
        for (name, header) in [
            ("dsp_host", [0x444b4448, 0x0001_0000]),
            ("store_reader_info", [0x444b5352, 1]),
        ] {
            let item = image.plan.info.iter().find(|entry| entry.name == name);
            assert_eq!(
                item.map(|i| &i.words[..2]),
                has_peer.then_some(header.as_slice())
            );
        }
    }
}

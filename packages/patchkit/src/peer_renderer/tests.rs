use super::*;
use crate::dko::{DkoReloc, DkoSection, DkoSymbol};

fn object(text: &str) -> Dko {
    Dko {
        format: crate::dko::FORMAT,
        arch: "cf".into(),
        source_sha256: "0".repeat(64),
        toolchain: Default::default(),
        sections: vec![DkoSection {
            name: ".text".into(),
            kind: "text".into(),
            align: 2,
            size: text.len() as u32 / 2,
            hex: text.into(),
        }],
        symbols: vec![DkoSymbol {
            name: ENTRY.into(),
            section: Some(".text".into()),
            value: 0,
            global: true,
        }],
        relocs: vec![],
    }
}

#[test]
fn only_a_bounded_local_unprivileged_renderer_can_be_packed() {
    let mut renderer = object("4e75");
    assert_eq!(code("test/renderer", &renderer).unwrap(), [0x4e, 0x75]);

    renderer.symbols[0].value = 2;
    assert!(
        code("test/renderer", &renderer)
            .unwrap_err()
            .0
            .contains("start")
    );
    renderer.symbols[0].value = 0;
    renderer.relocs.push(DkoReloc {
        section: ".text".into(),
        offset: 0,
        rtype: "cf.32".into(),
        symbol: "foreign".into(),
        addend: 0,
    });
    assert!(
        code("test/renderer", &renderer)
            .unwrap_err()
            .0
            .contains("without relocations")
    );

    for hex in ["4ef940000000", "60000020", "60020080123456784e75", "4ed0"] {
        assert!(
            code("test/renderer", &object(hex))
                .unwrap_err()
                .0
                .contains("non-local")
        );
    }
    assert!(
        code("test/renderer", &object("f4e84e75"))
            .unwrap_err()
            .0
            .contains("unsupported")
    );
    assert!(
        code("test/renderer", &object("0080"))
            .unwrap_err()
            .0
            .contains("truncated")
    );
    assert!(
        code("test/renderer", &object("4e71"))
            .unwrap_err()
            .0
            .contains("falls through")
    );
    let too_large = "4e71".repeat(wire::MAX_CODE_BYTES / 2 + 1);
    assert!(
        code("test/renderer", &object(&too_large))
            .unwrap_err()
            .0
            .contains("fit")
    );
}

#[test]
fn a_compiled_fixture_packs_with_its_machine_key_and_target() {
    use crate::module::{LibrarySource, selected_library};
    use crate::pack::{PackOptions, pack_module};

    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    if !crate::build::toolchain::Env::new(&root).m68k_or_skip() {
        return;
    }
    let ids = ["test/peer-machine".into()];
    let mut lib = selected_library(&root, &LibrarySource::default(), false, &ids, &ids).unwrap();
    let id = &ids[0];
    let target = &lib
        .get(id)
        .unwrap()
        .manifest
        .object
        .iter()
        .find(|r| r.place == PLACE)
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
    let renderer = packed.dkm.peer_renderer().unwrap().unwrap();
    assert_eq!(
        renderer.header().device(),
        u32::from(register::device_id(target).unwrap())
    );
    assert_eq!(
        renderer.header().machine_key(),
        register::machine_key(id, "pcm")
    );
    assert!(wire::valid_code_len(renderer.code().len()));
    assert_eq!(crate::dkm::needs(&packed.bytes).unwrap().dsp_area, 0);

    let other = crate::devdata::all()
        .iter()
        .find(|d| d.digikit_id.is_some() && d.identity.capabilities.dsp != "peer")
        .unwrap();
    let refused = pack_module(
        &lib,
        id,
        &PackOptions {
            device: Some(other.short.clone()),
            ..Default::default()
        },
    );
    assert!(matches!(refused, Err(error) if error.0.contains("is not built for")));

    // A manifest can name a target, but it cannot grant a missing backend.
    let manifest = &mut lib
        .modules
        .iter_mut()
        .find(|m| &m.manifest.module.id == id)
        .unwrap()
        .manifest;
    manifest.module.ports.push(format!("{}-test", other.short));
    manifest
        .object
        .iter_mut()
        .find(|r| r.place == PLACE)
        .unwrap()
        .devices
        .push(other.short.clone());
    let refused = pack_module(
        &lib,
        id,
        &PackOptions {
            device: Some(other.short.clone()),
            ..Default::default()
        },
    );
    assert!(
        matches!(refused, Err(error) if error.0.contains("does not support a peer audio renderer"))
    );
}

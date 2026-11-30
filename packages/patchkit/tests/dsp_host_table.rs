//! The `dsp_host` table that the emulator image of a peer device publishes (core/peer-audio) is a DspHost 1.0 table of kind peer that
//! offers a voice and a sample part and no effects, and `dkrt_sdk::dsp_host::DspHost::from_info` accepts it. The table is 32-bit
//! ColdFire data; the SDK reads the layout of its own pointer width, so the words of the image are written into that layout. The part
//! tables are placed data the plan does not record: their facts (limits, calls) are checked by the peer-audio host test and the
//! machines and samples service tests.
use dkrt_sdk::dsp_host::{self, DspHost, Kind};
use dkrt_sdk::{E_CONTRACT, E_FORMAT, E_MISSING};
use patchkit::{apply, module::Library, port::Registry};
use std::ffi::c_void;
use std::path::Path;

/// `dk_dsp_host_v1` in the layout of this host (the field order of sdk/include/dk/host/dsp_host.h).
#[repr(C)]
struct Native {
    magic: u32,
    major: u16,
    minor: u16,
    size: u32,
    kind: u32,
    voices: *const c_void,
    samples: *const c_void,
    effects: *const c_void,
}

fn table_of(words: &[u32]) -> Native {
    assert_eq!(words[2], 28, "the ColdFire table is 16 + 3 * 4 bytes");
    Native {
        magic: words[0],
        major: (words[1] >> 16) as u16,
        minor: words[1] as u16,
        size: std::mem::size_of::<Native>() as u32,
        kind: words[3],
        voices: words[4] as usize as *const c_void,
        samples: words[5] as usize as *const c_void,
        effects: words[6] as usize as *const c_void,
    }
}

fn from_info(table: &Native) -> Result<DspHost, i32> {
    // SAFETY: the table is a live repr(C) value of the size its `size` field says.
    unsafe { DspHost::from_info((table as *const Native).cast()) }
}

#[test]
fn the_dsp_host_table_of_the_peer_image_is_a_version_1_peer_table_with_voice_and_sample_parts() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let target = patchkit::devdata::all()
        .iter()
        .find(|dev| dev.identity.capabilities.dsp == "peer")
        .expect("a peer audio target");
    // The newest stock image of the target (names are the device name and the version), and the device file by its short name.
    let mut images: Vec<_> = std::fs::read_dir(root.join("firmware"))
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(&target.name) && n.ends_with(".syx"))
        })
        .collect();
    images.sort();
    let Some(Ok(raw)) = images.last().map(std::fs::read) else {
        return;
    };
    let Some(lib) = Library::scan_repo_or_skip(&root) else {
        return;
    };
    let registry = Registry::from_dir(&root.join("ports")).unwrap();

    let (modules, _) = lib.with_requires(&target.patch_sets["emulator"]).unwrap();
    let image = apply::apply(&raw, &registry, &lib, &modules).unwrap();
    let entry = image
        .plan
        .info
        .iter()
        .find(|entry| entry.name == "dsp_host")
        .expect("the emulator image publishes dsp_host");
    let words = &entry.words;
    assert!(words.len() >= 7);
    assert_eq!(words[0], dsp_host::MAGIC);
    assert_eq!(
        words[1],
        u32::from(dsp_host::MAJOR) << 16 | u32::from(dsp_host::MINOR)
    );
    assert_ne!(words[4], 0, "a voice part");
    assert_ne!(words[5], 0, "a sample part");
    assert_eq!(words[6], 0, "the peer offers no effects");

    let table = table_of(words);
    assert_eq!(from_info(&table).unwrap().kind(), Kind::Peer);

    // a corrupted table is refused, each in its own way
    let bad = |edit: &dyn Fn(&mut Native)| {
        let mut t = table_of(words);
        edit(&mut t);
        from_info(&t).err()
    };
    assert_eq!(bad(&|t| t.magic ^= 1), Some(E_FORMAT));
    assert_eq!(bad(&|t| t.major += 1), Some(E_CONTRACT));
    assert_eq!(bad(&|t| t.size -= 8), Some(E_FORMAT));
    assert_eq!(bad(&|_| ()), None);
    assert_eq!(
        unsafe { DspHost::from_info(std::ptr::null()) }.err(),
        Some(E_MISSING)
    );

    // the peer image alone (the first-flash set) publishes the table only with the peer host in the set
    let (modules, _) = lib
        .with_requires(&target.patch_sets["device-peer"])
        .unwrap();
    let image = apply::apply(&raw, &registry, &lib, &modules).unwrap();
    assert!(image.plan.info.iter().all(|entry| entry.name != "dsp_host"));
}

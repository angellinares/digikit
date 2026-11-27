//! The `voice_host` table that the emulator image of a peer device publishes (core/peer-audio) is a VoiceHost 1.0 table of the facts
//! of the device file, and `dkrt_sdk::voice_host::VoiceHost::from_info` accepts it. The table is 32-bit ColdFire data; the SDK reads the
//! layout of its own pointer width, so the words of the image are written into that layout (the function pointers stand in as non-zero
//! words: nothing is called here).
use dkrt_sdk::sample_store::{self, SampleStore};
use dkrt_sdk::voice_host::{self, VoiceHost};
use dkrt_sdk::{E_CONTRACT, E_FORMAT, E_MISSING};
use patchkit::{apply, module::Library, port::Registry};
use std::ffi::c_void;
use std::path::Path;

/// `dk_voice_host_v1` in the layout of this host (the field order of sdk/include/dk/host/voice_host.h).
#[repr(C)]
struct Native {
    magic: u32,
    major: u16,
    minor: u16,
    size: u32,
    tracks: u16,
    types_max: u16,
    payload_bytes_max: u32,
    state_bytes_max: u32,
    budget: u32,
    flags: u32,
    ctx: *mut c_void,
    calls: [usize; 4],
}

fn table_of(words: &[u32]) -> Native {
    assert_eq!(words[2], 52, "the ColdFire table is 32 + 5 * 4 bytes");
    Native {
        magic: words[0],
        major: (words[1] >> 16) as u16,
        minor: words[1] as u16,
        size: std::mem::size_of::<Native>() as u32,
        tracks: (words[3] >> 16) as u16,
        types_max: words[3] as u16,
        payload_bytes_max: words[4],
        state_bytes_max: words[5],
        budget: words[6],
        flags: words[7],
        ctx: words[8] as usize as *mut c_void,
        calls: [9, 10, 11, 12].map(|i| words[i] as usize),
    }
}

fn from_info(table: &Native) -> Result<VoiceHost, i32> {
    // SAFETY: the table is a live repr(C) value of the size its `size` field says.
    unsafe { VoiceHost::from_info((table as *const Native).cast()) }
}

#[test]
fn the_voice_host_table_of_the_peer_image_is_a_version_1_table_of_the_device_facts() {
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
    let device: toml::Table = std::fs::read_dir(root.join("devices"))
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "toml"))
        .filter_map(|p| std::fs::read_to_string(p).ok()?.parse::<toml::Table>().ok())
        .find(|t| {
            t.get("device")
                .and_then(|d| d.get("short"))
                .and_then(|s| s.as_str())
                == Some(&target.short)
        })
        .expect("the device file of the target");
    let peer = device["adapter"]["peer_audio"].as_table().unwrap();
    let fact = |key: &str| peer[key].as_integer().unwrap() as u32;

    let (modules, _) = lib.with_requires(&target.patch_sets["emulator"]).unwrap();
    let image = apply::apply(&raw, &registry, &lib, &modules).unwrap();
    let entry = image
        .plan
        .info
        .iter()
        .find(|entry| entry.name == "voice_host")
        .expect("the emulator image publishes voice_host");
    let words = &entry.words;
    assert!(words.len() >= 13);
    assert_eq!(words[0], voice_host::MAGIC);
    assert_eq!(
        words[1],
        u32::from(voice_host::MAJOR) << 16 | u32::from(voice_host::MINOR)
    );
    assert_eq!(words[3] >> 16, fact("digital_tracks"));
    assert_eq!(words[3] & 0xffff, fact("voice_types"));
    assert_eq!(words[4], 56 + fact("voice_code_bytes"));
    assert!(words[5] > 0 && words[5] < fact("voice_stride"));
    assert_eq!(words[6], fact("voice_budget"));
    assert_eq!(words[7], 0, "the peer plays mono voices");
    assert!(words[8..13].iter().all(|w| *w != 0), "ctx and four calls");

    let table = table_of(words);
    let host = from_info(&table).unwrap();
    assert_eq!(u32::from(host.tracks()), fact("digital_tracks"));
    assert_eq!(u32::from(host.types_max()), fact("voice_types"));
    assert_eq!(host.payload_bytes_max(), words[4]);
    assert_eq!(host.state_bytes_max(), words[5]);
    assert_eq!(host.budget(), fact("voice_budget"));
    assert!(!host.stereo());

    // a corrupted table is refused, each in its own way
    let bad = |edit: &dyn Fn(&mut Native)| {
        let mut t = table_of(words);
        edit(&mut t);
        from_info(&t).err()
    };
    assert_eq!(bad(&|t| t.magic ^= 1), Some(E_FORMAT));
    assert_eq!(bad(&|t| t.major += 1), Some(E_CONTRACT));
    assert_eq!(bad(&|t| t.size -= 8), Some(E_FORMAT));
    assert_eq!(bad(&|t| t.calls[2] = 0), Some(E_FORMAT));
    assert_eq!(bad(&|_| ()), None);
    assert_eq!(
        unsafe { VoiceHost::from_info(std::ptr::null()) }.err(),
        Some(E_MISSING)
    );

    // the sample_store table: SampleStore 1.0, the pool facts of the device file (the ColdFire table is 24 + 5 * 4 bytes)
    let store = image
        .plan
        .info
        .iter()
        .find(|entry| entry.name == "sample_store")
        .expect("the emulator image publishes sample_store");
    let w = &store.words;
    assert_eq!(w[0], sample_store::MAGIC);
    assert_eq!(
        w[1],
        u32::from(sample_store::MAJOR) << 16 | u32::from(sample_store::MINOR)
    );
    assert_eq!(w[2], 44);
    assert_eq!(w[3] >> 16, fact("pool_entries"));
    assert_eq!(w[3] & 0xffff, 0, "the peer keeps mono: no stereo flag");
    assert_eq!(w[4], fact("heap_bytes"));
    assert_eq!(w[5], 224);
    assert!(w[6..11].iter().all(|x| *x != 0), "ctx and four calls");
    #[repr(C)]
    struct NativeStore {
        magic: u32,
        major: u16,
        minor: u16,
        size: u32,
        entries: u16,
        flags: u16,
        heap_bytes: u32,
        chunk_frames: u32,
        ctx: *mut c_void,
        calls: [usize; 4],
    }
    let native = NativeStore {
        magic: w[0],
        major: (w[1] >> 16) as u16,
        minor: w[1] as u16,
        size: std::mem::size_of::<NativeStore>() as u32,
        entries: (w[3] >> 16) as u16,
        flags: w[3] as u16,
        heap_bytes: w[4],
        chunk_frames: w[5],
        ctx: w[6] as usize as *mut c_void,
        calls: [7, 8, 9, 10].map(|i| w[i] as usize),
    };
    // SAFETY: a live repr(C) value of the size its `size` field says.
    let pool = unsafe { SampleStore::from_info((&native as *const NativeStore).cast()) }.unwrap();
    assert_eq!(u32::from(pool.entries()), fact("pool_entries"));
    assert_eq!(pool.heap_bytes(), fact("heap_bytes"));
    assert_eq!(pool.chunk_frames(), 224);
    assert!(!pool.stereo());

    // the device publishes the table only with the peer host in the set
    let (modules, _) = lib.with_requires(&target.patch_sets["device"]).unwrap();
    let image = apply::apply(&raw, &registry, &lib, &modules).unwrap();
    assert!(
        image
            .plan
            .info
            .iter()
            .all(|entry| entry.name != "voice_host" && entry.name != "sample_store")
    );
}

//! The seam between this table and the MAIN side of the peer audio module: the real `PeerVoices` over the real `dsp_host` table (voice host and sample store parts) of
//! `runtime/platform/peer-audio/src/main` (dsp host, voice host, owner map and sample store, built for the host), with the packed `test/sine`
//! voice. Only the mailbox transport under them is fake (`real_host/shim.c`): a peer that acknowledges every command at once.
//! Needs `pnpm nx:pilot run test/sine:pack`.
use super::*;
use dkrt_sdk::dsp_host::DspHost;
use dkrt_sdk::sample_store::SampleStore;
use std::ffi::{c_char, c_int, c_void, CString};
use std::format;
use std::path::{Path, PathBuf};
use std::process::Command;

extern "C" {
    fn dlopen(path: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
}

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Builds the real host sources and the shim into a library and returns the two parts of its `dsp_host` table.
fn tables() -> (VoiceHost, SampleStore) {
    let root = repo();
    let main = root.join("runtime/platform/peer-audio/src/main");
    let dir = std::env::temp_dir().join(format!("peer-real-host-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let lib = dir.join("host.so");
    let status = Command::new("cc")
        .args([
            "-std=c11", "-Wall", "-Wextra", "-Werror", "-shared", "-fPIC", "-I",
        ])
        .arg(root.join("sdk/include"))
        .arg("-I")
        .arg(root.join("ports/bindings/include"))
        .arg(root.join("services/machines/src/peer_voices/real_host/shim.c"))
        .arg(main.join("dsp_host.c"))
        .arg(main.join("voice_host.c"))
        .arg(main.join("owner_map.c"))
        .arg(main.join("sample_store.c"))
        .arg("-o")
        .arg(&lib)
        .status()
        .expect("cc runs");
    assert!(
        status.success(),
        "the peer-audio MAIN sources build for the host"
    );
    let path = CString::new(lib.to_str().unwrap()).unwrap();
    // SAFETY: the library was just built; the table function takes no arguments and returns a pointer to a static table that lives as
    // long as the library, which stays loaded for the test process.
    unsafe {
        let handle = dlopen(path.as_ptr(), 2);
        assert!(!handle.is_null(), "the host library loads");
        let table: extern "C" fn() -> *const u8 =
            std::mem::transmute(dlsym(handle, c"shim_dsp_host_table".as_ptr()));
        let dsp = DspHost::from_info(table()).expect("a DspHost 1.0 table");
        let host = dsp.voices().expect("a VoiceHost 1.0 part");
        let store = dsp.samples().expect("a SampleStore 1.0 part");
        let _ = std::fs::remove_dir_all(&dir);
        (host, store)
    }
}

/// The DSP section of the packed fixture.
fn packed_voice() -> std::vec::Vec<u8> {
    let path = repo().join("dist/modules/st/sine.dkm");
    let file = std::fs::read(&path)
        .unwrap_or_else(|_| panic!("missing {path:?}: run pnpm nx:pilot run test/sine:pack"));
    let be = |at: u32| u32::from_be_bytes(file[at as usize..at as usize + 4].try_into().unwrap());
    let start = be(dkneeds::H_DSP_OFF) as usize;
    file[start..start + be(dkneeds::H_DSP_SIZE) as usize].to_vec()
}

#[test]
fn the_table_installs_and_retires_on_the_real_voice_host_and_the_owner_reaches_the_sample_store() {
    let (host, store) = tables();
    let voice = packed_voice();
    assert!(dkneeds::peer_voice::has_magic(&voice));
    let mut voices = PeerVoices::new(host);
    let owner = ConsumerId::new(3);
    // the machine types of the run-time range: the host takes the one it is asked for, in a slot of its own
    let ty = 0x41;
    voices
        .stage(owner, 0x77, ty, &voice)
        .expect("the host accepts the first install call");
    let mut passes = 0;
    while !voices.activate(owner).expect("the install does not fail") {
        passes += 1;
        assert!(passes < 100, "the install finishes");
    }
    assert_eq!(voices.active_type(owner), Some(ty));
    // the owner key of the table is the one the host's owner map and the sample store use
    let id = u32::from(owner.get());
    let Ok(Step::Done(token)) = (0..50)
        .find_map(|_| match store.reserve(id, 0, 16, 48_000, 1) {
            Ok(Step::Loading) => None,
            other => Some(other),
        })
        .unwrap()
    else {
        panic!("reserve finishes")
    };
    let pcm = [0i16; 16];
    assert!(matches!(
        store.write(id, 0, token, 0, &pcm, 1),
        Ok(Step::Done(()))
    ));
    let published = (0..50).find_map(|_| match store.publish(id, 0, token) {
        Ok(Step::Loading) => None,
        other => Some(other),
    });
    assert!(matches!(published, Some(Ok(Step::Done(())))));
    let mut passes = 0;
    while !voices.retire(owner).expect("the retire does not fail") {
        passes += 1;
        assert!(passes < 100, "the retire finishes");
    }
    assert_eq!(voices.active_type(owner), None);
    // the owner no longer maps to a type
    assert!(store.reserve(id, 0, 16, 48_000, 1).is_err());
}

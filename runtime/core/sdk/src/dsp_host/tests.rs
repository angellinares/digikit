extern crate std;
use super::table::Table;
use super::*;
use crate::{E_CONTRACT, E_FORMAT, E_MISSING};
use core::ffi::c_void;
use core::mem::{align_of, offset_of, size_of};

const P: usize = size_of::<usize>();

/// The layout written in `sdk/include/dk/host/dsp_host.h`, which `sdk/tests/host/dsp_host.c` checks with the same formulas.
#[test]
fn the_layout_follows_the_c_header() {
    assert_eq!(offset_of!(Table, major), 4);
    assert_eq!(offset_of!(Table, minor), 6);
    assert_eq!(offset_of!(Table, size), 8);
    assert_eq!(offset_of!(Table, kind), 12);
    assert_eq!(offset_of!(Table, voices), 16);
    assert_eq!(offset_of!(Table, samples), 16 + P);
    assert_eq!(offset_of!(Table, effects), 16 + 2 * P);
    assert_eq!(size_of::<Table>(), 16 + 3 * P);
    assert_eq!(align_of::<Table>(), P);
}

unsafe extern "C" fn nop() -> i32 {
    0
}

/// The part tables as the C headers lay them out (their own layout tests are in `voice_host` and `sample_store`).
#[repr(C)]
struct VoicePart {
    magic: u32,
    major: u16,
    minor: u16,
    size: u32,
    limits: [u32; 5],
    ctx: *mut c_void,
    calls: [Option<unsafe extern "C" fn() -> i32>; 4],
}

#[repr(C)]
struct SamplePart {
    magic: u32,
    major: u16,
    minor: u16,
    size: u32,
    entries: u16,
    flags: u16,
    heap_bytes: u32,
    chunk_frames: u32,
    ctx: *mut c_void,
    calls: [Option<unsafe extern "C" fn() -> i32>; 4],
}

fn voice_part() -> VoicePart {
    VoicePart {
        magic: crate::voice_host::MAGIC,
        major: crate::voice_host::MAJOR,
        minor: crate::voice_host::MINOR,
        size: size_of::<VoicePart>() as u32,
        limits: [4 | 2 << 16, 4096, 256, 100, 0],
        ctx: core::ptr::null_mut(),
        calls: [Some(nop); 4],
    }
}

fn sample_part() -> SamplePart {
    SamplePart {
        magic: crate::sample_store::MAGIC,
        major: crate::sample_store::MAJOR,
        minor: crate::sample_store::MINOR,
        size: size_of::<SamplePart>() as u32,
        entries: 16,
        flags: 0,
        heap_bytes: 1000,
        chunk_frames: 224,
        ctx: core::ptr::null_mut(),
        calls: [Some(nop); 4],
    }
}

fn table(kind: u32, voices: *const c_void, samples: *const c_void) -> Table {
    Table {
        magic: MAGIC,
        major: MAJOR,
        minor: MINOR,
        size: size_of::<Table>() as u32,
        kind,
        voices,
        samples,
        effects: core::ptr::null(),
    }
}

fn read(t: &Table) -> Result<DspHost, i32> {
    unsafe { DspHost::from_info((t as *const Table).cast()) }
}

fn ptr<T>(part: &T) -> *const c_void {
    (part as *const T).cast()
}

#[test]
fn the_parts_come_from_their_own_readers() {
    let (v, s) = (voice_part(), sample_part());
    let host = read(&table(KIND_PEER, ptr(&v), ptr(&s))).unwrap();
    assert_eq!(host.kind(), Kind::Peer);
    assert_eq!(host.voices().unwrap().tracks(), 4);
    assert_eq!(host.samples().unwrap().entries(), 16);
}

#[test]
fn an_absent_part_is_none_and_the_other_part_stays() {
    let s = sample_part();
    let host = read(&table(KIND_SHARC, core::ptr::null(), ptr(&s))).unwrap();
    assert_eq!(host.kind(), Kind::Sharc);
    assert!(host.voices().is_none() && host.samples().is_some());
    let v = voice_part();
    let host = read(&table(KIND_PEER, ptr(&v), core::ptr::null())).unwrap();
    assert!(host.voices().is_some() && host.samples().is_none());
}

#[test]
fn a_part_that_fails_its_reader_is_absent() {
    let (mut v, mut s) = (voice_part(), sample_part());
    v.major += 1;
    s.magic = 0;
    let host = read(&table(KIND_PEER, ptr(&v), ptr(&s))).unwrap();
    assert!(host.voices().is_none() && host.samples().is_none());
}

#[test]
fn a_table_is_refused_when_it_does_not_fit_this_crate() {
    assert_eq!(
        unsafe { DspHost::from_info(core::ptr::null()) }.err(),
        Some(E_MISSING)
    );
    let null = core::ptr::null();
    // A host that is not ready has magic 0.
    let mut t = table(KIND_PEER, null, null);
    t.magic = 0;
    assert_eq!(read(&t).err(), Some(E_FORMAT));
    let mut t = table(KIND_PEER, null, null);
    t.major = MAJOR + 1;
    assert_eq!(read(&t).err(), Some(E_CONTRACT));
    let mut t = table(KIND_PEER, null, null);
    t.size -= 1;
    assert_eq!(read(&t).err(), Some(E_FORMAT));
}

#[test]
fn a_longer_table_of_a_newer_minor_is_accepted_and_an_unknown_kind_is_kept() {
    let mut t = table(77, core::ptr::null(), core::ptr::null());
    t.minor = MINOR + 1;
    t.size += 8;
    assert_eq!(read(&t).unwrap().kind(), Kind::Other(77));
}

#[test]
fn the_name_hash_is_the_one_core_api_info_uses() {
    assert_eq!(NAME_HASH, dkneeds::keys::name_hash(NAME));
}

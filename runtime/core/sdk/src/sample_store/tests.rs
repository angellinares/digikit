extern crate std;
use super::*;
use crate::voice_host::Step;
use crate::{E_CONTRACT, E_FORMAT, E_MISSING, E_NOMEM, LOADING};
use core::ffi::c_void;
use core::mem::{align_of, offset_of, size_of};
use std::boxed::Box;

const P: usize = size_of::<usize>();

/// The layout written in `sdk/include/dk/host/sample_store.h`, which `sdk/tests/host/sample_store.c` checks with the same formulas.
#[test]
fn the_layout_follows_the_c_header() {
    use super::table::Table;
    assert_eq!(offset_of!(Table, major), 4);
    assert_eq!(offset_of!(Table, minor), 6);
    assert_eq!(offset_of!(Table, size), 8);
    assert_eq!(offset_of!(Table, entries), 12);
    assert_eq!(offset_of!(Table, flags), 14);
    assert_eq!(offset_of!(Table, heap_bytes), 16);
    assert_eq!(offset_of!(Table, chunk_frames), 20);
    assert_eq!(offset_of!(Table, ctx), 24);
    assert_eq!(offset_of!(Table, reserve), 24 + P);
    assert_eq!(offset_of!(Table, write), 24 + 2 * P);
    assert_eq!(offset_of!(Table, publish), 24 + 3 * P);
    assert_eq!(offset_of!(Table, clear), 24 + 4 * P);
    assert_eq!(size_of::<Table>(), 24 + 5 * P);
    assert_eq!(align_of::<Table>(), P);
}

/// A host that records what it was asked and answers with a fixed status.
#[repr(C)]
struct Fake {
    table: super::table::Table,
    status: i32,
}

unsafe extern "C" fn fake_reserve(
    ctx: *mut c_void,
    owner: u32,
    index: u32,
    frames: u32,
    rate: u32,
    channels: u32,
    token: *mut u32,
) -> i32 {
    assert_eq!(
        (owner, index, frames, rate, channels),
        (1, 2, 300, 44100, 2)
    );
    *token = 77;
    (*(ctx as *const Fake)).status
}
unsafe extern "C" fn fake_write(
    ctx: *mut c_void,
    owner: u32,
    index: u32,
    token: u32,
    offset: u32,
    pcm: *const i16,
    frames: u32,
) -> i32 {
    assert_eq!((owner, index, token, offset, frames), (1, 2, 77, 10, 3));
    assert_eq!(core::slice::from_raw_parts(pcm, 6), &[1, 2, 3, 4, 5, 6]);
    (*(ctx as *const Fake)).status
}
unsafe extern "C" fn fake_publish(ctx: *mut c_void, _owner: u32, _index: u32, token: u32) -> i32 {
    assert_eq!(token, 77);
    (*(ctx as *const Fake)).status
}
unsafe extern "C" fn fake_clear(ctx: *mut c_void, _owner: u32, _index: u32) -> i32 {
    (*(ctx as *const Fake)).status
}

fn fake(status: i32) -> Box<Fake> {
    let mut f = Box::new(Fake {
        table: super::table::Table {
            magic: MAGIC,
            major: MAJOR,
            minor: MINOR,
            size: size_of::<super::table::Table>() as u32,
            entries: 16,
            flags: 0,
            heap_bytes: 3_000_000,
            chunk_frames: 224,
            ctx: core::ptr::null_mut(),
            reserve: Some(fake_reserve),
            write: Some(fake_write),
            publish: Some(fake_publish),
            clear: Some(fake_clear),
        },
        status,
    });
    f.table.ctx = (&*f as *const Fake).cast_mut().cast();
    f
}

fn read(f: &Fake) -> Result<SampleStore, i32> {
    unsafe { SampleStore::from_info((&f.table as *const super::table::Table).cast()) }
}

#[test]
fn a_good_table_is_accepted_with_its_geometry() {
    let f = fake(0);
    let store = read(&f).unwrap();
    assert_eq!(
        (store.entries(), store.heap_bytes(), store.chunk_frames()),
        (16, 3_000_000, 224)
    );
    assert!(!store.stereo());
    let mut f = fake(0);
    f.table.flags = FLAG_STEREO;
    assert!(read(&f).unwrap().stereo());
}

#[test]
fn a_table_is_refused_when_it_does_not_fit_this_crate() {
    assert_eq!(
        unsafe { SampleStore::from_info(core::ptr::null()) }.err(),
        Some(E_MISSING)
    );
    let mut f = fake(0);
    f.table.magic = 0;
    assert_eq!(read(&f).err(), Some(E_FORMAT));
    let mut f = fake(0);
    f.table.major = MAJOR + 1;
    assert_eq!(read(&f).err(), Some(E_CONTRACT));
    let mut f = fake(0);
    f.table.size -= 1;
    assert_eq!(read(&f).err(), Some(E_FORMAT));
    let mut f = fake(0);
    f.table.clear = None;
    assert_eq!(read(&f).err(), Some(E_FORMAT));
    let mut f = fake(0);
    f.table.entries = 0;
    assert_eq!(read(&f).err(), Some(E_FORMAT));
    let mut f = fake(0);
    f.table.chunk_frames = 0;
    assert_eq!(read(&f).err(), Some(E_FORMAT));
    let mut f = fake(0);
    f.table.heap_bytes = 0;
    assert_eq!(read(&f).err(), Some(E_FORMAT));
}

#[test]
fn a_longer_table_of_a_newer_minor_is_accepted() {
    let mut f = fake(0);
    f.table.minor = MINOR + 1;
    f.table.size += 8;
    assert!(read(&f).is_ok());
}

#[test]
fn calls_map_the_status_words() {
    let f = fake(0);
    let store = read(&f).unwrap();
    assert_eq!(store.reserve(1, 2, 300, 44100, 2), Ok(Step::Done(77)));
    assert_eq!(
        store.write(1, 2, 77, 10, &[1, 2, 3, 4, 5, 6], 2),
        Ok(Step::Done(()))
    );
    assert_eq!(store.publish(1, 2, 77), Ok(Step::Done(())));
    assert_eq!(store.clear(1, 2), Ok(Step::Done(())));

    let f = fake(LOADING);
    let store = read(&f).unwrap();
    assert_eq!(store.reserve(1, 2, 300, 44100, 2), Ok(Step::Loading));
    assert_eq!(store.publish(1, 2, 77), Ok(Step::Loading));
    assert_eq!(store.clear(1, 2), Ok(Step::Loading));

    let f = fake(E_NOMEM);
    let store = read(&f).unwrap();
    assert_eq!(store.reserve(1, 2, 300, 44100, 2), Err(E_NOMEM));

    let f = fake(5);
    let store = read(&f).unwrap();
    assert_eq!(store.clear(1, 2), Err(E_FORMAT));
}

#[test]
fn a_write_is_checked_before_it_reaches_the_host() {
    let f = fake(0);
    let store = read(&f).unwrap();
    assert_eq!(store.write(1, 2, 77, 0, &[], 1), Err(E_FORMAT));
    assert_eq!(store.write(1, 2, 77, 0, &[1, 2, 3], 2), Err(E_FORMAT));
    assert_eq!(store.write(1, 2, 77, 0, &[1, 2], 0), Err(E_FORMAT));
    let too_many = std::vec![0i16; 225];
    assert_eq!(store.write(1, 2, 77, 0, &too_many, 1), Err(E_FORMAT));
}

#[test]
fn the_name_hash_is_the_one_core_api_info_uses() {
    assert_eq!(NAME_HASH, dkneeds::keys::name_hash(NAME));
}

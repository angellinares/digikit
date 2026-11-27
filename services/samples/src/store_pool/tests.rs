//! The pool of a module over a fake SampleStore and a fake file reader: which store calls a module's request ends in, for which owner and index.
use super::*;
use crate::table::{pool_add, pool_clear, pool_info, pool_set, pool_status, PoolTable};
use core::ffi::{c_void, CStr};
use dkrt_sdk::sample::RATE;
use dkrt_sdk::sample_tracks::{LOADING, READY, UNUSED};
use dkrt_sdk::{DkrtStoreFile, E_FORMAT};
use dkrt_test_support::FakeCore;
use std::boxed::Box;
use std::cell::RefCell;
use std::string::String;
use std::vec;
use std::vec::Vec;

#[derive(Clone, Debug, PartialEq)]
enum Call {
    Reserve {
        owner: u32,
        index: u32,
        frames: u32,
        rate: u32,
        channels: u32,
    },
    Write {
        owner: u32,
        index: u32,
        token: u32,
        offset: u32,
        pcm: Vec<i16>,
    },
    Publish {
        owner: u32,
        index: u32,
        token: u32,
    },
    Clear {
        owner: u32,
        index: u32,
    },
}

#[derive(Default)]
struct Host {
    calls: Vec<Call>,
    /// Answer LOADING to every call that is not a repeat of the one before.
    loading: bool,
    reserve_status: i32,
    publish_status: i32,
    /// The owners the host knows (their voice is installed); `None`: every owner. Others get `E_NOT_FOUND` from `reserve` and `clear`.
    known: Option<Vec<u32>>,
    tokens: u32,
    files: Vec<(String, Vec<u8>)>,
}

std::thread_local! { static HOST: RefCell<Host> = RefCell::new(Host::default()); }

fn unknown(owner: u32) -> bool {
    HOST.with(|h| {
        h.borrow()
            .known
            .as_ref()
            .is_some_and(|known| !known.contains(&owner))
    })
}

/// The answer of a call: record it; LOADING when the host is slow and this is not the repeat of the call before.
fn answer(call: Call, status: i32) -> i32 {
    HOST.with(|h| {
        let mut h = h.borrow_mut();
        let repeat = h.calls.last() == Some(&call);
        h.calls.push(call);
        if h.loading && !repeat {
            1
        } else {
            status
        }
    })
}

unsafe extern "C" fn reserve(
    _: *mut c_void,
    owner: u32,
    index: u32,
    frames: u32,
    rate: u32,
    channels: u32,
    token: *mut u32,
) -> i32 {
    let status = if unknown(owner) {
        dkrt_sdk::E_NOT_FOUND
    } else {
        HOST.with(|h| h.borrow().reserve_status)
    };
    let next = HOST.with(|h| h.borrow().tokens) + 1;
    *token = next;
    let result = answer(
        Call::Reserve {
            owner,
            index,
            frames,
            rate,
            channels,
        },
        status,
    );
    if result == 0 {
        HOST.with(|h| h.borrow_mut().tokens = next);
    }
    result
}
unsafe extern "C" fn write(
    _: *mut c_void,
    owner: u32,
    index: u32,
    token: u32,
    offset: u32,
    pcm: *const i16,
    frames: u32,
) -> i32 {
    // the channels of the entry are not an argument; the test passes whole frames and reads them back by the reserve before
    let channels = HOST.with(|h| {
        h.borrow().calls.iter().rev().find_map(|c| match c {
            Call::Reserve { channels, .. } => Some(*channels),
            _ => None,
        })
    });
    let pcm = core::slice::from_raw_parts(pcm, (frames * channels.unwrap()) as usize).to_vec();
    answer(
        Call::Write {
            owner,
            index,
            token,
            offset,
            pcm,
        },
        0,
    )
}
unsafe extern "C" fn publish(_: *mut c_void, owner: u32, index: u32, token: u32) -> i32 {
    let status = HOST.with(|h| h.borrow().publish_status);
    answer(
        Call::Publish {
            owner,
            index,
            token,
        },
        status,
    )
}
unsafe extern "C" fn clear(_: *mut c_void, owner: u32, index: u32) -> i32 {
    let status = if unknown(owner) {
        dkrt_sdk::E_NOT_FOUND
    } else {
        0
    };
    answer(Call::Clear { owner, index }, status)
}

/// The layout of `sample_store.h` on the host (the sdk's own test checks it against the header).
#[repr(C)]
struct StoreTable {
    magic: u32,
    major: u16,
    minor: u16,
    size: u32,
    entries: u16,
    flags: u16,
    heap_bytes: u32,
    chunk_frames: u32,
    ctx: *mut c_void,
    reserve: Option<unsafe extern "C" fn(*mut c_void, u32, u32, u32, u32, u32, *mut u32) -> i32>,
    write: Option<unsafe extern "C" fn(*mut c_void, u32, u32, u32, u32, *const i16, u32) -> i32>,
    publish: Option<unsafe extern "C" fn(*mut c_void, u32, u32, u32) -> i32>,
    clear: Option<unsafe extern "C" fn(*mut c_void, u32, u32) -> i32>,
}

unsafe extern "C" fn open(path: *const u8, out: *mut DkrtStoreFile) -> i32 {
    let path = CStr::from_ptr(path.cast()).to_str().unwrap();
    HOST.with(|h| {
        let h = h.borrow();
        match h
            .files
            .iter()
            .position(|(name, _)| path.ends_with(name.as_str()))
        {
            Some(i) => {
                (*out).first = i as u32 + 1;
                (*out).size = h.files[i].1.len() as u32;
                i as i32 + 1
            }
            None => dkrt_sdk::E_NOT_FOUND,
        }
    })
}
unsafe extern "C" fn read(file: *const DkrtStoreFile, sector: u32, _: u32, dst: *mut u8) -> i32 {
    HOST.with(|h| {
        let h = h.borrow();
        let data = &h.files[(*file).first as usize - 1].1;
        let from = sector as usize * 512;
        for i in 0..512 {
            *dst.add(i) = data.get(from + i).copied().unwrap_or(0);
        }
    });
    0
}
unsafe extern "C" fn close(_: i32) {}

#[repr(C)]
struct ReaderTable {
    magic: u32,
    version: u32,
    open: Option<unsafe extern "C" fn(*const u8, *mut DkrtStoreFile) -> i32>,
    read: Option<unsafe extern "C" fn(*const DkrtStoreFile, u32, u32, *mut u8) -> i32>,
    close: Option<unsafe extern "C" fn(i32)>,
}

/// A native sample file (`frames` frames, `channels` channels): frame `i` has the value `value(i)` in the left channel and its negation halved in the right.
fn value(i: u32) -> i16 {
    ((i * 37) % 2000) as i16 - 1000
}
fn native(frames: u32, channels: u32) -> Vec<u8> {
    let mut f = vec![0u8; 64];
    f[1] = (channels - 1) as u8;
    f[4..8].copy_from_slice(&(frames * 2 * channels).to_be_bytes());
    f[8..12].copy_from_slice(&RATE.to_be_bytes());
    for i in 0..frames {
        f.extend(value(i).to_be_bytes());
        if channels == 2 {
            f.extend((-value(i) / 2).to_be_bytes());
        }
    }
    f.extend([0u8; 16]);
    f
}

fn add_file(name: &str, frames: u32, channels: u32) {
    HOST.with(|h| {
        h.borrow_mut()
            .files
            .push((name.into(), native(frames, channels)))
    });
}

struct Rig {
    core: FakeCore,
    table: &'static PoolCell,
    pool: StorePool,
    overviews: Box<Overviews>,
}

/// A store of 4 entries, `chunk` frames to a write and the stereo flag `flags`.
fn rig(chunk: u32, flags: u16) -> Rig {
    HOST.with(|h| *h.borrow_mut() = Host::default());
    let store = Box::leak(Box::new(StoreTable {
        magic: dkrt_sdk::sample_store::MAGIC,
        major: dkrt_sdk::sample_store::MAJOR,
        minor: dkrt_sdk::sample_store::MINOR,
        size: core::mem::size_of::<StoreTable>() as u32,
        entries: 4,
        flags,
        heap_bytes: 1 << 20,
        chunk_frames: chunk,
        ctx: core::ptr::null_mut(),
        reserve: Some(reserve),
        write: Some(write),
        publish: Some(publish),
        clear: Some(clear),
    }));
    let reader = Box::leak(Box::new(ReaderTable {
        magic: 0x444b_5352,
        version: 1,
        open: Some(open),
        read: Some(read),
        close: Some(close),
    }));
    // SAFETY: the tables above have the layouts the two readers check
    let (store, reader) = unsafe {
        (
            SampleStore::from_info((store as *const StoreTable).cast()).unwrap(),
            StoreReader::from_table((reader as *const ReaderTable).cast()).unwrap(),
        )
    };
    let table: &'static PoolCell = Box::leak(Box::new(PoolCell::new(PoolTable::new())));
    let core = FakeCore::new();
    PoolTable::reset(table, &core, true);
    Rig {
        core,
        table,
        pool: StorePool::new(store, reader),
        overviews: Box::new(Overviews::new()),
    }
}

impl Rig {
    /// A module with consumer id `owner` opens its pool and gives the handle.
    fn open(&mut self, owner: u8) -> u32 {
        self.core.source.set(owner);
        let handle = self.pool.open(&self.core, self.table);
        assert!(handle > 0, "open: {handle}");
        handle as u32
    }
    fn set(&self, handle: u32, index: u32, file: &str) -> i32 {
        let path = std::format!("{file}\0");
        // SAFETY: NUL-terminated
        unsafe { pool_set(self.table, &self.core, handle, index, path.as_ptr()) }
    }
    fn add(&self, handle: u32, file: &str) -> i32 {
        let path = std::format!("{file}\0");
        // SAFETY: NUL-terminated
        unsafe { pool_add(self.table, &self.core, handle, path.as_ptr()) }
    }
    fn status(&self, handle: u32, index: u32) -> i32 {
        pool_status(self.table, &self.core, handle, index)
    }
    fn token(&self, handle: u32, index: u32) -> u32 {
        let mut out = [0u8; 16];
        // SAFETY: 16 bytes
        assert_eq!(
            unsafe { pool_info(self.table, &self.core, handle, index, out.as_mut_ptr()) },
            0
        );
        u32::from_be_bytes([out[12], out[13], out[14], out[15]])
    }
    fn run(&mut self, ticks: u32) {
        for _ in 0..ticks {
            self.pool.tick(&self.core, self.table, &mut self.overviews);
        }
    }
}

fn calls() -> Vec<Call> {
    HOST.with(|h| h.borrow().calls.clone())
}
fn took(calls: &[Call], owner: u32, index: u32) -> Vec<Call> {
    calls
        .iter()
        .filter(|c| match c {
            Call::Reserve {
                owner: o, index: i, ..
            }
            | Call::Write {
                owner: o, index: i, ..
            }
            | Call::Publish {
                owner: o, index: i, ..
            }
            | Call::Clear { owner: o, index: i } => (*o, *i) == (owner, index),
        })
        .cloned()
        .collect()
}

#[test]
fn a_load_of_pool_index_i_ends_in_reserve_write_publish_for_the_owner_and_index() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    let h = r.open(5);
    assert_eq!(r.set(h, 3, "a.nat"), 0);
    r.run(20);
    let pcm: Vec<i16> = (0..100).map(value).collect();
    assert_eq!(
        calls(),
        [
            Call::Reserve {
                owner: 5,
                index: 3,
                frames: 100,
                rate: RATE,
                channels: 1
            },
            Call::Write {
                owner: 5,
                index: 3,
                token: 1,
                offset: 0,
                pcm
            },
            Call::Publish {
                owner: 5,
                index: 3,
                token: 1
            },
        ]
    );
    assert_eq!(r.status(h, 3), READY);
    assert_eq!(r.token(h, 3), 1);
}

#[test]
fn a_load_is_written_in_order_in_chunks_of_at_most_chunk_frames() {
    let mut r = rig(100, 0);
    add_file("a.nat", 700, 1);
    let h = r.open(5);
    r.add(h, "a.nat");
    r.run(60);
    let mut next = 0;
    let mut all = Vec::new();
    for call in calls() {
        if let Call::Write { offset, pcm, .. } = call {
            assert!(pcm.len() <= 100 && !pcm.is_empty());
            assert_eq!(offset, next, "a chunk starts where the last one ended");
            next += pcm.len() as u32;
            all.extend(pcm);
        }
    }
    assert_eq!(all, (0..700).map(value).collect::<Vec<_>>());
    assert!(matches!(calls().last(), Some(Call::Publish { .. })));
    assert_eq!(r.status(h, 0), READY);
}

#[test]
fn stereo_goes_to_the_host_unfolded_and_the_entry_reports_what_the_host_keeps() {
    for (flags, kept) in [(0u16, 1), (dkrt_sdk::sample_store::FLAG_STEREO, 2)] {
        let mut r = rig(224, flags);
        add_file("s.nat", 50, 2);
        let h = r.open(5);
        r.add(h, "s.nat");
        r.run(10);
        let write = calls().into_iter().find_map(|c| match c {
            Call::Write { pcm, .. } => Some(pcm),
            _ => None,
        });
        let expect: Vec<i16> = (0..50).flat_map(|i| [value(i), -value(i) / 2]).collect();
        assert_eq!(write.unwrap(), expect);
        assert!(matches!(calls()[0], Call::Reserve { channels: 2, .. }));
        let mut out = [0u8; 16];
        // SAFETY: 16 bytes
        unsafe { pool_info(r.table, &r.core, h, 0, out.as_mut_ptr()) };
        assert_eq!(u32::from_be_bytes([out[8], out[9], out[10], out[11]]), kept);
    }
}

#[test]
fn a_call_that_answers_loading_is_repeated_with_the_same_arguments() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    HOST.with(|h| h.borrow_mut().loading = true);
    let h = r.open(5);
    r.add(h, "a.nat");
    r.run(20);
    let c = calls();
    assert_eq!(c.len(), 6, "reserve, write and publish, each twice: {c:?}");
    for pair in c.chunks(2) {
        assert_eq!(pair[0], pair[1]);
    }
    assert_eq!(r.status(h, 0), READY);
}

#[test]
fn no_space_and_a_refused_publish_are_reported_to_the_module() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    HOST.with(|h| h.borrow_mut().reserve_status = dkrt_sdk::E_NOMEM);
    let h = r.open(5);
    r.add(h, "a.nat");
    r.run(10);
    assert_eq!(r.status(h, 0), E_TOO_BIG);
    assert!(calls().iter().all(|c| matches!(c, Call::Reserve { .. })));

    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    HOST.with(|h| h.borrow_mut().publish_status = E_FORMAT);
    let h = r.open(5);
    r.add(h, "a.nat");
    r.run(10);
    assert_eq!(r.status(h, 0), E_FORMAT);
}

#[test]
fn replacing_an_entry_clears_it_and_publishes_the_new_sample_with_a_new_token() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    add_file("b.nat", 40, 1);
    let h = r.open(5);
    r.set(h, 1, "a.nat");
    r.run(10);
    assert_eq!(r.token(h, 1), 1);
    r.set(h, 1, "b.nat");
    assert_eq!(r.status(h, 1), dkrt_sdk::sample_tracks::QUEUED);
    r.run(10);
    let c = took(&calls(), 5, 1);
    assert!(matches!(c[3], Call::Clear { owner: 5, index: 1 }), "{c:?}");
    assert!(matches!(c[4], Call::Reserve { frames: 40, .. }));
    assert!(matches!(c.last(), Some(Call::Publish { token: 2, .. })));
    assert_eq!((r.status(h, 1), r.token(h, 1)), (READY, 2));
}

#[test]
fn a_newer_request_replaces_a_load_in_flight() {
    let mut r = rig(10, 0);
    add_file("a.nat", 400, 1);
    add_file("b.nat", 40, 1);
    let h = r.open(5);
    r.set(h, 0, "a.nat");
    r.run(5);
    assert_eq!(r.status(h, 0), LOADING);
    r.set(h, 0, "b.nat");
    r.run(20);
    assert_eq!(r.status(h, 0), READY);
    assert_eq!(r.token(h, 0), 2);
    let writes = calls()
        .iter()
        .filter(|c| matches!(c, Call::Write { .. }))
        .count();
    assert!(writes < 20, "the first file was not written to its end");
}

#[test]
fn clearing_an_entry_clears_it_in_the_host_once() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    let h = r.open(5);
    r.set(h, 2, "a.nat");
    r.run(10);
    assert_eq!(pool_clear(r.table, &r.core, h, 2), 0);
    assert_eq!(r.status(h, 2), UNUSED);
    r.run(10);
    let c = calls();
    assert_eq!(c.last(), Some(&Call::Clear { owner: 5, index: 2 }));
    pool_clear(r.table, &r.core, h, 2);
    r.run(10);
    assert_eq!(
        calls(),
        c,
        "an entry the host holds nothing for is not cleared again"
    );
}

#[test]
fn releasing_a_module_clears_its_entries_and_frees_its_slot() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    let h = r.open(5);
    r.set(h, 0, "a.nat");
    r.set(h, 2, "a.nat");
    r.run(20);
    let before = calls().len();
    r.pool.release(&r.core, r.table, 5);
    assert_eq!(
        r.status(h, 0),
        dkrt_sdk::E_NOT_FOUND,
        "the pool is closed at once"
    );
    r.run(10);
    assert_eq!(
        calls()[before..],
        [
            Call::Clear { owner: 5, index: 0 },
            Call::Clear { owner: 5, index: 2 }
        ]
    );
    // the slot is free again: a module fits where the full set was
    r.open(6);
}

#[test]
fn two_modules_have_separate_owners_and_pools() {
    let mut r = rig(224, 0);
    add_file("a.nat", 30, 1);
    add_file("b.nat", 20, 1);
    let first = r.open(3);
    let second = r.open(4);
    assert_ne!(first, second);
    r.set(first, 1, "a.nat");
    r.set(second, 1, "b.nat");
    r.run(20);
    let c = calls();
    assert!(matches!(
        took(&c, 3, 1)[0],
        Call::Reserve { frames: 30, .. }
    ));
    assert!(matches!(
        took(&c, 4, 1)[0],
        Call::Reserve { frames: 20, .. }
    ));
    assert_eq!((r.status(first, 1), r.status(second, 1)), (READY, READY));
    assert_eq!(r.open(3), first, "the same module gets the same handle");
}

#[test]
fn open_refuses_no_module_one_module_too_many_and_an_index_past_the_store() {
    let mut r = rig(224, 0);
    add_file("a.nat", 30, 1);
    r.core.source.set(0);
    assert_eq!(r.pool.open(&r.core, r.table), dkrt_sdk::E_NOT_FOUND);
    let h = r.open(3);
    for owner in 4..3 + STORE_CLIENTS as u8 {
        r.open(owner);
    }
    r.core.source.set(3 + STORE_CLIENTS as u8);
    assert_eq!(r.pool.open(&r.core, r.table), E_POOL);
    assert_eq!(r.set(h, 4, "a.nat"), E_POOL, "the store has 4 entries");
}

#[test]
fn as_many_modules_as_the_host_has_voice_types_hold_pools() {
    // the count is the device files' `voice_types` (the host table's `types_max`), most of all peer devices
    let mut r = rig(224, 0);
    add_file("a.nat", 30, 1);
    let handles: Vec<u32> = (1..=STORE_CLIENTS as u8).map(|o| r.open(o)).collect();
    for (i, h) in handles.iter().enumerate() {
        assert_eq!(r.set(*h, 0, "a.nat"), 0, "module {i}");
    }
    r.run(20 * STORE_CLIENTS as u32);
    for (i, h) in handles.iter().enumerate() {
        assert_eq!(r.status(*h, 0), READY, "module {i}");
        assert_eq!(
            took(&calls(), i as u32 + 1, 0).len(),
            3,
            "reserve, write, publish for owner {}",
            i + 1
        );
    }
}

#[test]
fn a_request_before_the_host_knows_the_owner_is_kept_and_retried_until_it_does() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    HOST.with(|h| h.borrow_mut().known = Some(vec![]));
    let h = r.open(5);
    assert_eq!(r.set(h, 0, "a.nat"), 0);
    r.run(10);
    let waiting = calls();
    assert!(
        waiting.len() >= 5 && waiting.iter().all(|c| matches!(c, Call::Reserve { .. })),
        "the reserve is repeated: {waiting:?}"
    );
    assert!(
        waiting.len() <= 10,
        "one store call for each tick: {waiting:?}"
    );
    assert_eq!(
        r.status(h, 0),
        LOADING,
        "not a failure while the owner is unknown"
    );

    // the voice install reaches the host
    HOST.with(|h| h.borrow_mut().known = Some(vec![5]));
    r.run(20);
    assert_eq!(r.status(h, 0), READY);
    assert!(matches!(
        calls().last(),
        Some(Call::Publish { owner: 5, .. })
    ));
}

#[test]
fn closing_the_client_ends_the_retry_of_an_owner_the_host_never_learned() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    HOST.with(|h| h.borrow_mut().known = Some(vec![]));
    let h = r.open(5);
    r.set(h, 0, "a.nat");
    r.run(6);
    r.pool.release(&r.core, r.table, 5);
    r.run(4);
    let after = calls().len();
    r.run(10);
    assert_eq!(
        calls().len(),
        after,
        "no store call is made for the closed client"
    );
    assert_eq!(r.status(h, 0), dkrt_sdk::E_NOT_FOUND, "the pool is closed");
    assert_eq!(r.open(5), h, "the slot is free again");
}

#[test]
fn an_unknown_owner_after_the_reserve_is_an_error() {
    let mut r = rig(10, 0);
    add_file("a.nat", 100, 1);
    let h = r.open(5);
    r.set(h, 0, "a.nat");
    r.run(2);
    assert_eq!(r.status(h, 0), LOADING);
    // the host drops the owner while the chunks are written
    HOST.with(|h| h.borrow_mut().publish_status = dkrt_sdk::E_NOT_FOUND);
    r.run(40);
    assert_eq!(r.status(h, 0), dkrt_sdk::E_NOT_FOUND);
}

#[test]
fn peaks_of_another_entry_are_recounted_from_its_file_after_a_retry() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    add_file("b.nat", 700, 1);
    let h = r.open(5);
    r.set(h, 1, "a.nat");
    r.set(h, 3, "b.nat");
    r.run(30);
    let c = (h - 1) as usize;
    let peaks = |r: &Rig, index: u32, token: u32| {
        let mut out = [0u8; 2048];
        // SAFETY: 2048 bytes
        let n = unsafe { StorePool::peaks(&r.overviews, c, index, token, out.as_mut_ptr(), 2048) };
        (n, out)
    };

    // entry 3 was loaded last: its overview is there. Entry 1 is not: not ready, until a tick recounts it.
    let (token3, token1) = (r.token(h, 3), r.token(h, 1));
    let (n, _) = peaks(&r, 3, token3);
    assert_eq!(n, 350, "two frames for each bin: 700 / ceil(700 / 512)");
    assert_eq!(peaks(&r, 1, token1).0, dkrt_sdk::E_CHANGED);
    r.run(10);
    let (n, bytes) = peaks(&r, 1, token1);
    assert_eq!(n, 100, "one bin for each frame of a short sample");
    let min = i16::from_ne_bytes([bytes[0], bytes[1]]);
    let max = i16::from_ne_bytes([bytes[2], bytes[3]]);
    assert_eq!((min, max), (value(0).min(0), value(0).max(0)));

    // the overview is now entry 1's; entry 3 asks again and is counted again
    assert_eq!(peaks(&r, 3, token3).0, dkrt_sdk::E_CHANGED);
    r.run(10);
    assert_eq!(peaks(&r, 3, token3).0, 350);

    // a stale token is refused and never recounted
    assert_eq!(peaks(&r, 1, 99).0, dkrt_sdk::E_CHANGED);
    r.run(10);
    assert_eq!(peaks(&r, 1, 99).0, dkrt_sdk::E_CHANGED);

    // a reload makes its entry the overview
    r.set(h, 3, "a.nat");
    r.run(20);
    assert_eq!(peaks(&r, 3, r.token(h, 3)).0, 100);
}

#[test]
fn a_recount_answers_not_ready_until_the_whole_file_is_counted() {
    let mut r = rig(224, 0);
    add_file("a.nat", 100, 1);
    add_file("b.nat", 3000, 1);
    let h = r.open(5);
    r.set(h, 1, "b.nat");
    r.set(h, 2, "a.nat");
    r.run(60);
    let c = (h - 1) as usize;
    let token = r.token(h, 1);
    let mut out = [0u8; 2048];
    let mut ask = |r: &Rig| {
        // SAFETY: 2048 bytes
        unsafe { StorePool::peaks(&r.overviews, c, 1, token, out.as_mut_ptr(), 2048) }
    };
    assert_eq!(ask(&r), dkrt_sdk::E_CHANGED);
    r.run(1);
    assert_eq!(ask(&r), dkrt_sdk::E_CHANGED, "started, not done");
    r.run(40);
    assert!(ask(&r) > 0);
}

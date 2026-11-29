//! Boot-time loading (docs/plans/digikit-runtime.md decision 9, Phase 6; finding 37).
//!
//! `dkrt_boot` runs once per boot from the main-OS task, just before the MainScreenView constructor (`src/cf/tramp.s`
//! `dkrt_boot_hook`): the block read, the DSP and the block-frame interrupt work there and the machine view is not built yet.
//! It reads the selection record, decides about safe mode, raises the boot counter, and loads the selected modules in order
//! through the same loader as ever (a module that fails is skipped and reported; the others load). DSP code is sent with
//! `dl_send` and awaited by polling the state machine here (bounded); what has not finished when the bound is reached continues
//! in the UI-loop hook as before. The boot counter is cleared by `ui_pass` once the session has been stable: `STABLE_BLOCKS` DSP blocks (30 s)
//! after the first UI-loop pass, in a safe boot too. A boot that dies before then counts as bad. The level of the boot (normal, safe or core-only) is
//! `level::decide`'s; a boot the counter caused counts itself, a key or flag safe boot does not, and a core-only boot that crashes caused never clears the
//! counter (the package file written, or RETRY, does).
//!
//! The record is the only thing the runtime writes to the card here, and only to its two sectors (`store::Layout::sel_a`/`sel_b`), through
//! `block_write`, which refuses a write when the card's area is not ours (`card.rs`): then the boot counter is not raised either.

use crate::platform::st;
use crate::boot_env::{BootEnv, RealBootEnv};
use crate::level::{decide, CoreOnlyReason, Inputs, Level, PackageStatus, SafeReason};
use crate::safe_mode::{key_held_with, DKRT_STABLE_BLOCKS, KEEP_COUNTER, LATE_FLOOR};
use crate::selection::{current_with, update_with, Choice, REC, REC_COPY, REC_VALID};
use crate::{card, fault, dlog, store};
use core::ptr::{addr_of, addr_of_mut};
use dkrt_sdk::sel::{self, Record};
use dkrt_abi::boot_path::{path_hash, pick_index};
use dkrt_abi::module::{shown_name, LOG_NAME};
use dkrt_sdk::*;



pub(crate) const INFO_MAGIC: u32 = 0x444b_4254; // "DKBT"

#[no_mangle]
pub static mut DKRT_BOOT: DkrtBootInfo = DkrtBootInfo {
    magic: 0,
    version: 1,
    safe: 0,
    reason: 0,
    counter: 0,
    seq: 0,
    copy: 0,
    count: 0,
    loaded: 0,
    ui_reached: 0,
    results: [0; SEL_MAX],
    core_cause: 0,
    stable: 0,
    needs: [[0; NEEDS_LEN]; SEL_MAX],
    states: [STATE_SELECTED; SEL_MAX],
    detail: [[0; 2]; SEL_MAX],
    unloads: 0,
    reloads: 0,
    memory_damaged: 0,
    package_block_bytes: 0,
    memory_on_heap: 0,
    heap_total: 0,
    heap_free: 0,
    heap_largest: 0,
};

/// The file name of each module of this boot's selection (the part of its path after the last `/`, up to `NAME_LEN - 1` bytes, NUL padded): the LOADS
/// command reports it with the result, and the record may change after the boot (a SELECT).
pub use dkrt_abi::state::NAME_LEN;
pub(crate) static mut BOOT_NAME: [[u8; NAME_LEN]; SEL_MAX] = [[0; NAME_LEN]; SEL_MAX];

/// The file name of module `k` of this boot's selection (NUL padded, `NAME_LEN` bytes).
pub unsafe fn boot_name(k: usize) -> *const u8 {
    addr_of!(BOOT_NAME[k]) as *const u8
}

/// `dkrt_boot_name`: copy the name of index `k` to `out` (`NAME_LEN` bytes); `E_NOT_FOUND` past `SEL_MAX`.
pub unsafe fn name_copy(k: usize, out: *mut u8) -> i32 {
    if k >= SEL_MAX {
        return dkrt_sdk::E_NOT_FOUND;
    }
    let src = boot_name(k);
    let mut i = 0;
    while i < NAME_LEN {
        *out.add(i) = *src.add(i);
        i += 1;
    }
    dkrt_sdk::OK
}

/// The states of this boot's modules (`dkrt_abi::state`): a view of `DKRT_BOOT.states` and `.detail`.
pub fn states() -> dkrt_abi::state::BootStates<'static> {
    let b = info();
    dkrt_abi::state::BootStates { states: &mut b.states, detail: &mut b.detail }
}

/// The module records `LOADS` reports, as `dkrt_abi::state::LoadsView`.
pub fn loads_view() -> dkrt_abi::state::LoadsView<'static> {
    let b = info();
    dkrt_abi::state::LoadsView {
        count: b.count as usize,
        results: &b.results,
        states: &b.states,
        detail: &b.detail,
        needs: &b.needs,
        names: unsafe { &*addr_of!(BOOT_NAME) },
    }
}

/// Paths of the selection this boot loaded (for CAPACITY).
pub fn selected() -> u32 {
    info().count
}

pub fn info() -> &'static mut DkrtBootInfo {
    unsafe { &mut *addr_of_mut!(DKRT_BOOT) }
}

/// The boot hook (once per boot, main-OS task).
#[no_mangle]
pub unsafe extern "C" fn dkrt_boot() {
    crate::state::init_once();
    enter(crate::dev::valid(), &RealBootEnv::new());
}

/// `dkrt_boot` over a device validity and a boot env. An invalid device object (a patch bug, no firmware to read) takes no boot at all: no module loads, nothing is written, and no
/// package is attached (the attach belongs to `run`, once the level is known), so every hook answers with the core's default and the firmware stays stock.
///
/// The arena is no longer set up in `state::init_once`: the claim of the runtime's memory (`BootEnv::claim_memory`) and `arena::init` over it run in `run`, so the arena
/// exists only in a boot that `run`s. An unpatched or invalid device returns here first, claims nothing and leaves the arena empty (`arena::bounds` 0, `alloc` finds
/// nothing, `RuntimeMemory` has no blocks): no module loads in such a boot, so nothing asks it for memory.
pub(crate) unsafe fn enter<E: BootEnv>(device_valid: bool, env: &E) {
    if !device_valid {
        return;
    }
    if info().magic == INFO_MAGIC {
        return; // the constructor ran once already: a second call is a bug, not a second boot
    }
    run(env);
}

/// The boot over `env` (`dkrt_boot` with the device's, the host tests with a fake card): the selection record, the safe-mode decision, the boot counter, the tables of the
/// selection, the providers and the package manager's load. The firmware's own parts (the settings, the crash record's RAM, the intro screen) are `BootEnv` steps.
fn is_core_only(level: Level) -> bool {
    // if chain, no `match` (see `level::SafeReason`)
    if let Level::CoreOnly(_) = level {
        true
    } else {
        false
    }
}

pub(crate) unsafe fn run<E: BootEnv>(env: &E) {
    let b = info();
    b.magic = INFO_MAGIC;
    b.version = 1;
    let (rec, copy, unreadable) = match current_with(env.platform()) {
        Choice::Use { record, copy, .. } => (Some(record), copy, false),
        Choice::Empty => (None, 0, false),
        Choice::Unreadable => (None, 0, true),
    };
    let valid = rec.is_some();
    let mut r = rec.unwrap_or(Record::empty());
    // the runtime's own memory, before stage 1 needs the package block. A refusal is reported and leaves the blocks empty: the boot runs core-only with its own cause (`CoreOnlyReason::MemoryUnavailable`), not a damaged package
    let memory = env.claim_memory();
    if let Err(refusal) = memory {
        refusal.report();
    }
    dlog::ev(logk::BOOT_START, dlog::INFO, [RUNTIME_VERSION, crate::platform::device(), r.stable_blocks, r.seq, r.boot_counter]);
    // the card's area: ours, blank or neither (read-only), before anything is written
    card::check_with(env.platform());
    // the settings record (the fx routes and send amounts): into RAM before the UI starts
    env.settings_load();
    // the crash record and the RAM probe of the boot before
    env.keep_probe();
    if env.crash_at_boot() {
        let seen = fault::seen();
        if seen.found != 0 && seen.stable != 0 {
            // the crashed boot had already cleared its counter: count it as bad now, and keep that one count until a boot with no crash
            // behind it has run 30 s (`ui_pass`)
            LATE_FLOOR = crate::safe_mode::count_late_crash(&mut r);
        }
    }
    b.seq = if valid { r.seq } else { 0 };
    b.copy = copy;
    b.counter = r.boot_counter;
    b.count = r.count;
    states().begin();
    REC = r;
    REC_VALID = valid;
    REC_COPY = copy;
    if r.stable_blocks != 0 {
        DKRT_STABLE_BLOCKS.0 = r.stable_blocks;
    }
    // the level of this boot (`level::decide`): the record cannot be read, or it asked for safe mode, or the key, or a DSP hang or panic record, or too many boots
    // that did not reach the stable period; and the state of the system package, which can make the boot core-only
    let mut level = decide(&Inputs {
        record_unreadable: unreadable,
        safe_once: r.flags & sel::FLAG_SAFE_ONCE != 0,
        safe_key_held: key_held_with(env.platform()),
        // a stop of the DSP or a panic in the boot before: one is enough, even after a stable boot; the selection stays as it is
        dsp_hang_seen: fault::seen().hang != 0,
        panic_seen: fault::seen().panic != 0,
        boot_counter: r.boot_counter,
        // no block, no package: the status stage 1 gives a package that has no room
        package: if memory.is_ok() { env.load_package() } else { PackageStatus::MemoryRefused },
    });
    dlog::ev(
        logk::BOOT_RECORD,
        dlog::INFO,
        [r.seq, copy, r.boot_counter, r.count, r.flags],
    );
    // a boot that the counter or crashes caused counts itself, and the one-shot flag is consumed, before any package code runs: a fault or a hang in the package's
    // entry then counts toward safe mode and core-only (`Level::counts_boot`); no core-only boot clears the counter, only a system.dksp write or RETRY
    if level == Level::Safe(SafeReason::Flag) || (is_core_only(level) && r.flags & sel::FLAG_SAFE_ONCE != 0) {
        // honoured once, or overruled by core-only (which comes first): clear the flag, so that RETRY or a new package is not followed by a surprise safe boot
        // (the counter is left as it is: no core-only boot clears it)
        r.flags &= !sel::FLAG_SAFE_ONCE;
        update_with(env.platform(), r, copy, valid);
    }
    let mut counted = crate::safe_mode::count_boot_with(env.platform(), level, r, copy, valid, card::writable());
    // the package gets the resident table and gives its hooks (declare-check-commit of its services); a core-only boot runs none of its code. The host directory is empty and
    // not ready until the core has filled its own entries (the block the package is placed in, before the package starts) and the package has filled its own at its entry; the
    // core marks it ready last, so a tool that reads it during the start sees no package, never a half-filled table.
    crate::host_dir::clear();
    if is_core_only(level) {
        // stage 1 may have placed the package (core-only by crashes): give its block back
        env.abandon_package();
    } else {
        let started = if let Some((lo, hi)) = env.package_extent() {
            crate::host_dir::publish_core(lo, hi);
            env.start_package()
        } else {
            // a package without a placed block cannot be told apart from none: it does not run
            false
        };
        if started {
            crate::host_dir::complete();
        } else {
            // the package was placed and its table accepted, yet it gave no hooks (or there is no block to audit): it cannot run on this core. The boot stays counted: the package's
            // entry ran, and a fault in it would have counted. Like every core-only boot, its stable period does not clear the count: repeated start failures climb to CORE_ONLY_AFTER
            env.abandon_package();
            crate::host_dir::clear();
            level = Level::CoreOnly(CoreOnlyReason::PackageIncompatible);
            // core-only comes first: it consumes the one-shot flag too (the record as counted above, so the count stays)
            if counted.flags & sel::FLAG_SAFE_ONCE != 0 {
                counted.flags &= !sel::FLAG_SAFE_ONCE;
                update_with(env.platform(), counted, copy, valid);
            }
        }
    }
    KEEP_COUNTER = level.keeps_counter();
    let core_only = is_core_only(level);
    if level != Level::Normal {
        // if chains, not a `match` (a jump table is not ColdFire code)
        let reason = if let Level::Safe(why) = level {
            why.code()
        } else if core_only {
            SAFE_CORE_ONLY
        } else {
            SAFE_NONE
        };
        let core_only_code = if let Level::CoreOnly(why) = level { why.code() } else { CORE_NONE };
        // a boot that loads no module (safe or core-only) reports `safe` to the hosts; the core-only reason is the SAFE event's argument 3
        b.safe = 1;
        b.reason = reason;
        b.core_cause = core_only_code;
        LATE_FLOOR = 0;
        dlog::ev(logk::SAFE, logk::F_ERROR, [reason, r.boot_counter, r.seq, core_only_code, 0]);
        // a safe or core-only boot loads no module: show its screen in place of the stock intro (no storage access, built here on the main-OS task)
        if let Level::CoreOnly(why) = level {
            crate::intro::show_core_only(why);
        } else {
            crate::intro::show_safe(reason);
        }
        // no provider loads and the installer writes nothing: every hook site stays stock
        if !core_only {
            // (a core-only boot has no package: nothing to tell, and every hook answers with the resident core's defaults)
            env.set_safe();
        }
        let mut k = 0;
        while k < SEL_MAX {
            b.results[k] = E_SAFE_MODE;
            k += 1;
        }
        states().skip_all(r.count as usize);
        return;
    }
    // raise the counter before anything of a module runs; the stable period clears it. This counts from the first boot: with no record
    // yet (a fresh flash) the write creates one. On a card the runtime does not write there is no counter, so no safe mode by counter
    // (ABOUT says so).
    r = counted;
    // The frames that carry DSP code do not flow yet (they start with the sound engine, later in the task), so a module's CF part
    // goes live now and its DSP part follows over the UI-loop passes (`LOADING` in the report until then).
    // the header table of every file of the selection, before the first load (reads the files; the staging buffer is free): the plan reads them
    env.read_tables(&r);
    // the providers for the hard needs the runtime does not meet, searched on the card from the header tables that read gave
    env.find_providers(r.count as usize);
    // the package manager orders the selection and the services it needs by the package graph, refuses what the graph or the rules of the core refuse, loads the rest (services
    // first), reports each module in selection order and the providers in the log
    env.load(&r);
    // module code has run: the guards of the arena and the package block
    crate::memory::audit();
    // the firmware heap's first sample: the capacity report shows it, and a corrupt heap is latched from here on
    crate::health::sample_heap_at_boot();
    // core/introblank: no module took the intro, so the black intro has nothing to wait for
    crate::intro::end_blank();
}

/// A 32-bit hash of each index's full selection path at this boot (0: no path; an index that a live load added past the boot's count has none). Written once, by the boot's
/// load loop (`note_boot_path`); a live load never writes it, so an index stays the index its path had at the boot, whichever module used it in between.
static mut BOOT_PATH: [u32; SEL_MAX] = [0; SEL_MAX];

/// The boot's load loop reads selection entry `k` with path `path`: its index belongs to that path from now on.
pub unsafe fn note_boot_path(k: usize, path: *const u8) {
    if k < SEL_MAX {
        BOOT_PATH[k] = path_hash(path);
    }
}

/// `pick_index` over this boot's record for the file at `path`.
pub unsafe fn live_index(path: *const u8, live: &[bool; SEL_MAX]) -> Result<usize, i32> {
    pick_index(path_hash(path), &*addr_of!(BOOT_PATH), info().count as usize, live)
}

/// The boot record's row of the index a live job started to load into, as it was before (`begin_live`): a load that fails puts it back.
struct Saved {
    k: usize,
    count: u32,
    state: u8,
    result: i32,
    needs: [u8; NEEDS_LEN],
    detail: [u32; 2],
    name: [u8; NAME_LEN],
}
static mut SAVED: Saved = Saved { k: SEL_MAX, count: 0, state: 0, result: 0, needs: [0; NEEDS_LEN], detail: [0; 2], name: [0; NAME_LEN] };

/// A live load of index `k` failed: the boot record is as before the job (an UNLOADED module stays UNLOADED, an index that was never used is SELECTED again and the count
/// is the old one), so a failed load leaves no FAILED row and no name behind. Only a load calls it: a reload that fails leaves the module FAILED.
pub unsafe fn restore_live(k: usize) {
    if k >= SEL_MAX || SAVED.k != k {
        return;
    }
    let b = info();
    b.count = SAVED.count;
    b.states[k] = SAVED.state;
    b.results[k] = SAVED.result;
    b.needs[k] = SAVED.needs;
    b.detail[k] = SAVED.detail;
    BOOT_NAME[k] = SAVED.name;
    SAVED.k = SEL_MAX;
}

/// A live job starts the load of selection index `k` (a load into a free index, or the load half of a reload): the module is INIT, the loaded count drops if it was ACTIVE,
/// an index past the boot's count joins it, and the result words of the last attempt are cleared.
pub unsafe fn begin_live(k: usize) {
    let b = info();
    SAVED = Saved { k, count: b.count, state: b.states[k], result: b.results[k], needs: b.needs[k], detail: b.detail[k], name: BOOT_NAME[k] };
    if b.states[k] == STATE_ACTIVE && b.loaded > 0 {
        b.loaded -= 1;
    }
    if k >= b.count as usize {
        b.count = k as u32 + 1;
    }
    b.states[k] = STATE_INIT;
    b.results[k] = OK;
    b.needs[k] = [0; NEEDS_LEN];
    b.detail[k] = [0; 2];
}

/// Module `k` was taken down by an unload: UNLOADED, and the loaded count drops if it was ACTIVE.
pub unsafe fn unloaded(k: usize) {
    if k >= SEL_MAX {
        return;
    }
    let b = info();
    if b.states[k] == STATE_ACTIVE && b.loaded > 0 {
        b.loaded -= 1;
    }
    b.states[k] = STATE_UNLOADED;
    b.results[k] = OK;
}

/// The result `res` of the load of selection entry `k` (the file at `path`): the boot record, the log events and the name the LOADS report shows.
pub unsafe fn report_module(k: usize, path: *const u8, res: i32, missing: &[u8; NEEDS_LEN], name: &[u8; LOG_NAME]) {
    let b = info();
    st().last_result = res;
    b.results[k] = res;
    if res == OK {
        b.loaded += 1;
    }
    let p = path;
    let mut at = 0;
    let mut i = 0;
    while i < SEL_PATH && *p.add(i) != 0 {
        if *p.add(i) == b'/' {
            at = i + 1;
        }
        i += 1;
    }
    let bad = if res == OK || res == LOADING { dlog::INFO } else { logk::F_ERROR };
    let mut leaf_len = 0;
    while at + leaf_len < SEL_PATH && *p.add(at + leaf_len) != 0 {
        leaf_len += 1;
    }
    let shown = shown_name(core::slice::from_raw_parts(p.add(at), leaf_len), name);
    let w = LOG_NAME;
    dlog::ev(
        logk::MOD_LOAD,
        bad,
        [k as u32, res as u32, dlog::word_of(shown.as_ptr(), 0, w), dlog::word_of(shown.as_ptr(), 4, w), dlog::word_of(shown.as_ptr(), 8, w)],
    );
    let mut j = 0;
    while j < NAME_LEN - 1 && at + j < SEL_PATH && *p.add(at + j) != 0 {
        BOOT_NAME[k][j] = *p.add(at + j);
        j += 1;
    }
    if res == E_IMPORT && missing[0] != 0 {
        let m = *missing;
        b.needs[k] = m;
        dlog::ev(
            logk::MOD_NEEDS,
            logk::F_ERROR,
            [k as u32, dlog::word_of(m.as_ptr(), 0, NEEDS_LEN), dlog::word_of(m.as_ptr(), 4, NEEDS_LEN), dlog::word_of(m.as_ptr(), 8, NEEDS_LEN), 0],
        );
    }
}

/// The boot record's account of a finished load of selection index `k` (`Ops::load`): its state and its row.
pub(crate) unsafe fn account_load(k: usize, path: *const u8, r: i32, missing: [u8; dkrt_sdk::NEEDS_LEN], name: &[u8; LOG_NAME]) {
    let missing = if r == E_IMPORT { missing } else { [0u8; dkrt_sdk::NEEDS_LEN] };
    states().finished(k, r);
    report_module(k, path, r, &missing, name);
}

/// The result `res` of the load of the provider file at the store path `path` (`services/<name>.dks`) that provides the service `hash`, loaded at `base` (0 when
/// it did not load): log only. The event is `MOD_LOAD` with the provider index (`dkrt_abi::module::PROVIDER_IDX`, not a selection index), the result, the first four
/// characters of the file name, the service hash and the base; the boot record and `LOADS` do not change.
pub unsafe fn report_provider(path: &[u8], res: i32, hash: u32, base: u32) {
    let mut at = 0;
    let mut i = 0;
    while i < path.len() {
        if path[i] == b'/' {
            at = i + 1;
        }
        i += 1;
    }
    let mut name = [0u8; 4];
    let mut j = 0;
    while j < 4 && at + j < path.len() {
        name[j] = path[at + j];
        j += 1;
    }
    let bad = if res == OK { dlog::INFO } else { logk::F_ERROR };
    dlog::ev(
        logk::MOD_LOAD,
        bad,
        [dkrt_abi::module::PROVIDER_IDX, res as u32, dlog::word_of(name.as_ptr(), 0, 4), hash, base],
    );
}

/// The DSP part of the module loaded for selection index `idx` is over with result `r` (called by the DSP loader).
pub unsafe extern "C" fn report_dsp(idx: u32, r: i32) {
    dlog::ev(logk::MOD_DSP, if r == OK { dlog::INFO } else { logk::F_ERROR }, [idx, r as u32, 0, 0, 0]);
    if (idx as usize) < SEL_MAX {
        // only a module that waits for its DSP part takes the result; an active or failed module keeps its record
        if states().dsp_done(idx as usize, r) {
            let b = info();
            b.results[idx as usize] = r;
            if r == OK {
                b.loaded += 1;
            }
        }
    }
}

/// Module `idx` of the selection was taken down because a service it needs failed (late teardown of a service whose DSP part failed): FAILED with `code`
/// (`E_MISSING`), the count of loaded modules corrected, one `MOD_DSP` event like the end of a DSP part.
pub unsafe extern "C" fn report_taken_down(idx: u32, code: i32) {
    if (idx as usize) < SEL_MAX {
        let b = info();
        let was_active = states().states[idx as usize] == dkrt_sdk::STATE_ACTIVE;
        if states().taken_down(idx as usize) {
            if was_active && b.loaded > 0 {
                b.loaded -= 1;
            }
            b.results[idx as usize] = code;
        }
    }
    dlog::ev(logk::MOD_DSP, logk::F_ERROR, [idx, code as u32, 0, 0, 0]);
}

pub unsafe fn boot_info(out: *mut DkrtBootInfo) {
    let b = info();
    let o = &mut *out;
    *o = DkrtBootInfo {
        magic: b.magic,
        version: b.version,
        safe: b.safe,
        reason: b.reason,
        counter: b.counter,
        seq: b.seq,
        copy: b.copy,
        count: b.count,
        loaded: b.loaded,
        ui_reached: b.ui_reached,
        results: b.results,
        core_cause: b.core_cause,
        stable: b.stable,
        needs: b.needs,
        states: b.states,
        detail: b.detail,
        unloads: b.unloads,
        reloads: b.reloads,
        memory_damaged: b.memory_damaged,
        package_block_bytes: b.package_block_bytes,
        memory_on_heap: b.memory_on_heap,
        heap_total: b.heap_total,
        heap_free: b.heap_free,
        heap_largest: b.heap_largest,
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_lock::LOCK;
    use dkrt_abi::plan::{Reason, Verdict};

    #[test]
    fn the_boot_record_feeds_the_loads_reply_and_the_boot_info_copy() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            *info() = core::mem::zeroed();
            info().count = 2;
            states().begin();
            states().planned(0, Verdict::Accepted);
            states().init(0);
            states().finished(0, OK);
            states().planned(1, Verdict::Refused(Reason::DuplicateKey(7, 99)));
            info().results[1] = E_PLAN_KEY;
            BOOT_NAME[0][..5].copy_from_slice(b"a.dkm");
            let mut out = [0u8; dkrt_abi::state::loads_len(SEL_MAX)];
            let n = dkrt_abi::state::loads_v2(&loads_view(), &mut out);
            assert_eq!(n, dkrt_abi::state::loads_len(2));
            assert_eq!(out[..2], [2, 2]);
            assert_eq!(out[2 + 4], STATE_ACTIVE);
            let e1 = 2 + dkrt_abi::state::LOADS_ENTRY;
            assert_eq!((out[e1 + 4], out[e1 + 11], out[e1 + 15]), (STATE_REFUSED, 7, 99));
            let mut copy: DkrtBootInfo = core::mem::zeroed();
            boot_info(&mut copy);
            assert_eq!((copy.states[..2].to_vec(), copy.detail[1]), (vec![STATE_ACTIVE, STATE_REFUSED], [7, 99]));
        }
    }
    #[test]
    fn boot_name_copies_the_name_of_an_index_and_refuses_one_past_the_selection() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            fresh_boot_record();
            BOOT_NAME[1][..5].copy_from_slice(b"b.dkm");
            let mut out = [0xffu8; NAME_LEN];
            assert_eq!(name_copy(1, out.as_mut_ptr()), OK);
            assert_eq!(&out[..6], b"b.dkm\0");
            assert_eq!(out[NAME_LEN - 1], 0);
            assert_eq!(name_copy(SEL_MAX, out.as_mut_ptr()), E_NOT_FOUND);
        }
    }

    /// `path` as the NUL-terminated selection path the loader hands to `report_module`.
    fn sel_path(p: &[u8]) -> [u8; SEL_PATH] {
        let mut out = [0u8; SEL_PATH];
        out[..p.len()].copy_from_slice(p);
        out
    }

    unsafe fn name_of(k: usize) -> [u8; NAME_LEN] {
        *addr_of!(BOOT_NAME[k])
    }

    unsafe fn fresh_boot_record() {
        *info() = core::mem::zeroed();
        BOOT_NAME = [[0; NAME_LEN]; SEL_MAX];
        states().begin();
    }

    #[test]
    fn a_module_report_keeps_the_file_leaf_and_names_the_missing_service_on_an_import_error() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            fresh_boot_record();
            let mut missing = [0u8; NEEDS_LEN];
            missing[..8].copy_from_slice(b"usb-bulk");
            let before = core::ptr::read_volatile(addr_of!(crate::dlog::DKRT_LOG_COUNT));
            report_module(1, sel_path(b"mods/deep/a.dkm").as_ptr(), E_IMPORT, &missing, &[0; LOG_NAME]);
            assert_eq!(info().results[1], E_IMPORT);
            assert_eq!(st().last_result, E_IMPORT);
            assert_eq!(info().loaded, 0, "only OK counts as loaded");
            assert_eq!(info().needs[1], missing);
            assert_eq!(name_of(1)[..6], *b"a.dkm\0");
            assert_eq!(info().needs[0], [0; NEEDS_LEN]);
            // the event of the missing module: one MOD_NEEDS with the error flag, the selection index and the name words of the missing module (the host's reading of it is `runtime-log.test.ts`)
            let needs: std::vec::Vec<crate::dlog::Ev> = (0..crate::dlog::RING).map(|i| (*addr_of!(crate::dlog::DKRT_LOG))[i]).filter(|e| e.seq > before && e.kind == logk::MOD_NEEDS).collect();
            assert_eq!(needs.len(), 1, "one MOD_NEEDS for one import error");
            assert_eq!((needs[0].flags & logk::F_ERROR, needs[0].a[0]), (logk::F_ERROR, 1));
            assert_eq!(needs[0].a[1], u32::from_be_bytes(*b"usb-"));

            // another error with a name set keeps no needs; an import error with no name keeps none either
            fresh_boot_record();
            report_module(0, sel_path(b"a.dkm").as_ptr(), E_INIT, &missing, &[0; LOG_NAME]);
            report_module(1, sel_path(b"b.dkm").as_ptr(), E_IMPORT, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            assert_eq!(info().needs, [[0; NEEDS_LEN]; SEL_MAX]);
            assert_eq!(info().results[..2], [E_INIT, E_IMPORT]);

            // OK counts, LOADING does not (the DSP part reports later), and a leaf over the name field is cut with its NUL kept
            fresh_boot_record();
            report_module(0, sel_path(b"x/ok.dkm").as_ptr(), OK, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            report_module(1, sel_path(b"x/dsp.dkm").as_ptr(), LOADING, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            assert_eq!(info().loaded, 1);
            let mut long = b"mods/".to_vec();
            long.extend_from_slice(&[b'n'; 40]);
            long.extend_from_slice(b".dkm");
            report_module(2, sel_path(&long).as_ptr(), OK, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            assert_eq!(name_of(2)[..NAME_LEN - 1], [b'n'; NAME_LEN - 1]);
            assert_eq!(name_of(2)[NAME_LEN - 1], 0);
        }
    }

    #[test]
    fn a_provider_report_is_a_log_event_only_and_a_dsp_report_updates_one_row() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            fresh_boot_record();
            info().count = 2;
            for k in 0..2 {
                states().planned(k, Verdict::Accepted);
                states().init(k);
                states().finished(k, LOADING);
            }
            let (results, states_before, loaded) = (info().results, info().states, info().loaded);
            report_provider(b"services/lfo.dks", OK, 0x1234, 0x0010_0000);
            report_provider(b"services/x", E_FORMAT, 0, 0);
            assert_eq!((info().results, info().states, info().loaded), (results, states_before, loaded));
            assert_eq!(*addr_of!(BOOT_NAME), [[0; NAME_LEN]; SEL_MAX]);

            report_dsp(0, OK);
            assert_eq!((info().results[0], info().states[0], info().loaded), (OK, STATE_ACTIVE, 1));
            assert_eq!((info().results[1], info().states[1]), (0, STATE_DSP_LOADING), "the other row is untouched");
            report_dsp(1, E_INIT);
            assert_eq!((info().results[1], info().states[1], info().loaded), (E_INIT, STATE_FAILED, 1));
            // an index past the selection changes nothing
            let before = (info().results, info().states, info().loaded);
            report_dsp(SEL_MAX as u32, E_INIT);
            assert_eq!((info().results, info().states, info().loaded), before);
        }
    }

    #[test]
    fn a_dsp_report_for_a_module_that_is_not_waiting_for_its_dsp_changes_nothing() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            fresh_boot_record();
            info().count = 2;
            for k in 0..2 {
                states().planned(k, Verdict::Accepted);
                states().init(k);
            }
            // module 0 is active (no DSP part); module 1 failed in its init
            states().finished(0, OK);
            report_module(0, sel_path(b"a.dkm").as_ptr(), OK, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            states().finished(1, E_INIT);
            report_module(1, sel_path(b"b.dkm").as_ptr(), E_INIT, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            let before = (info().results, info().states, info().loaded);
            report_dsp(0, E_INIT);
            report_dsp(1, OK);
            assert_eq!((info().results, info().states, info().loaded), before);
        }
    }

    fn h(p: &str) -> u32 {
        let mut v = p.as_bytes().to_vec();
        v.push(0);
        unsafe { path_hash(v.as_ptr()) }
    }

    #[test]
    fn the_boot_paths_are_noted_once_by_the_boot_and_a_live_load_never_changes_them() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            BOOT_PATH = [0; SEL_MAX];
            fresh_boot_record();
            info().count = 2;
            note_boot_path(0, b"modules/a.dkm\0".as_ptr());
            note_boot_path(1, b"modules/b.dkm\0".as_ptr());
            note_boot_path(SEL_MAX, b"x\0".as_ptr());
            // a live load of another file into index 1 (it was unloaded) overwrites the display name and nothing else
            begin_live(1);
            report_module(1, sel_path(b"modules/c.dkm").as_ptr(), OK, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            assert_eq!(&name_of(1)[..5], b"c.dkm");
            assert_eq!(BOOT_PATH[..2], [h("modules/a.dkm"), h("modules/b.dkm")]);
            let mut live = [false; SEL_MAX];
            live[1] = true;
            assert_eq!(live_index(b"modules/c.dkm\0".as_ptr(), &live), Ok(2));
            live[1] = false;
            assert_eq!(live_index(b"modules/b.dkm\0".as_ptr(), &live), Ok(1), "b comes back to its own index");
        }
    }

    #[test]
    fn a_failed_live_load_puts_the_boot_record_back() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            // an unloaded module stays UNLOADED, with its name and result
            fresh_boot_record();
            info().count = 1;
            states().planned(0, Verdict::Accepted);
            states().init(0);
            states().finished(0, OK);
            report_module(0, sel_path(b"modules/a.dkm").as_ptr(), OK, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            unloaded(0);
            let before = (info().count, info().states[0], info().results[0], info().loaded, name_of(0));
            begin_live(0);
            states().finished(0, E_INIT);
            report_module(0, sel_path(b"modules/other.dkm").as_ptr(), E_INIT, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            restore_live(0);
            assert_eq!((info().count, info().states[0], info().results[0], info().loaded, name_of(0)), before);
            // an index that was never used leaves no FAILED row, no name and no count
            begin_live(1);
            assert_eq!(info().count, 2);
            states().finished(1, E_INIT);
            report_module(1, sel_path(b"modules/new.dkm").as_ptr(), E_INIT, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            restore_live(1);
            assert_eq!((info().count, info().states[1], info().results[1], name_of(1)), (1, STATE_SELECTED, OK, [0; NAME_LEN]));
        }
    }

    #[test]
    fn a_live_job_moves_the_boot_record_through_init_active_and_unloaded() {
        let _g = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
        unsafe {
            fresh_boot_record();
            info().count = 2;
            for k in 0..2 {
                states().planned(k, Verdict::Accepted);
                states().init(k);
                states().finished(k, OK);
                report_module(k, sel_path(b"a.dkm").as_ptr(), OK, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            }
            assert_eq!((info().loaded, info().states[..2].to_vec()), (2, vec![STATE_ACTIVE, STATE_ACTIVE]));
            // an unload: UNLOADED, the loaded count drops once, the other module is untouched; a second one does not drop it again
            unloaded(0);
            assert_eq!((info().loaded, info().states[..2].to_vec(), info().results[0]), (1, vec![STATE_UNLOADED, STATE_ACTIVE], OK));
            unloaded(0);
            assert_eq!(info().loaded, 1);
            unloaded(SEL_MAX);
            // a load into the free index, and one into a new index that joins the count
            info().needs[0] = [7; NEEDS_LEN];
            info().results[0] = E_IMPORT;
            begin_live(0);
            assert_eq!((info().states[0], info().results[0], info().needs[0], info().count), (STATE_INIT, OK, [0; NEEDS_LEN], 2));
            begin_live(2);
            assert_eq!((info().states[2], info().count), (STATE_INIT, 3));
            assert!(states().finished(2, OK) && states().finished(0, LOADING));
            report_module(2, sel_path(b"new.dkm").as_ptr(), OK, &[0; NEEDS_LEN], &[0; LOG_NAME]);
            assert_eq!((info().loaded, info().states[..3].to_vec()), (2, vec![STATE_DSP_LOADING, STATE_ACTIVE, STATE_ACTIVE]));
            assert_eq!(name_of(2)[..8], *b"new.dkm\0");
            // the load half of a reload takes an active module to INIT and drops the count
            begin_live(1);
            assert_eq!((info().loaded, info().states[1]), (1, STATE_INIT));
        }
    }
}

//! The health report: the measurements of `core/health` with the arena and DSP area (`dkrt_health`), and the block clock.

use dkrt_abi::platform::Platform;
use crate::platform::has_dsp;
use crate::platform::st;
use crate::state::init_once;
use crate::{arena, store};
use crate::hooks;
use dkrt_sdk::*;

mod heap_sample;
use heap_sample::heap_sample;

extern "C" {
    // Symbols of core/health; each resolves to 0 when the module is not in the image (`[object] optional`).
    fn health_read();
    fn health_heap();
}

/// What core/health fills (`HealthRaw` of runtime/platform/health/src/cf/health.c): 20 words.
#[repr(C)]
struct HealthRaw {
    magic: u32,
    version: u32,
    blocks: u32,
    windows: u32,
    idle_total: u32,
    idle_win: u32,
    idle_ref: u32,
    dsp_avg: u32,
    dsp_max: u32,
    dsp_n: u32,
    dsp_last: u32,
    flags: u32,
    heap_total: u32,
    heap_free: u32,
    heap_largest: u32,
    heap_allocs: u32,
    heap_free_blocks: u32,
    heap_walked: u32,
    pad: [u32; 2],
}
const RAW_MAGIC: u32 = 0x484c_5448;
const RAW_WINDOW: u32 = 1;
const RAW_HEAP: u32 = 2;
const RAW_CUT: u32 = 4;
const RAW_BAD: u32 = 8;



/// The last result of the mailbox command `CMD_HEALTH` (the proof reads it).
#[no_mangle]
pub static mut DKRT_HEALTH: DkrtHealth = unsafe { core::mem::zeroed() };
/// The firmware's audio block counter of `p`, whatever runs the audio: the SHARC link's block interrupt or the MAIN audio tick that feeds the
/// peer CPU. `None` when the anchor does not point at a counter.
pub fn block_clock<P: Platform>(p: &P) -> Option<u32> {
    p.blocks()
}

/// Audio blocks counted since boot (1500 per second; wraps): the firmware's own counter (anchor `cf.link.site.block_isr.counter_lit`), so a clock for
/// a UI that refreshes at a bounded rate and for the stable period of safe mode. 0 when the anchor does not point at a counter and the
/// image has no `core/health` (whose own count is the fallback). Any task; reads one word.
#[no_mangle]
pub unsafe extern "C" fn dkrt_blocks() -> u32 {
    if let Some(b) = block_clock(&crate::platform::PLATFORM) {
        return b;
    }
    if !has_dsp() {
        return 0; // the fallback below is core/health's DSP count
    }
    if health_fn(health_read) == 0 {
        return 0;
    }
    let mut r: HealthRaw = core::mem::zeroed();
    let read: unsafe extern "C" fn(*mut HealthRaw) = core::mem::transmute(health_fn(health_read));
    read(&mut r);
    if r.magic == RAW_MAGIC {
        r.blocks
    } else {
        0
    }
}



fn health_fn(f: unsafe extern "C" fn()) -> usize {
    core::hint::black_box(f as usize)
}

/// The block counter that times the walks: the firmware's (1500 per second), a settable clock in host tests, `None` where there is none.
fn clock() -> Option<u32> {
    #[cfg(test)]
    if let Some(now) = fake_links::clock() {
        return now;
    }
    crate::platform::fw_blocks()
}

/// One heap walk, recorded in the sample (figures and corrupt latch) without the rest of a health report: the boot's and the display's. `false` when the image has no
/// core/health or the walk gave no figures. Task context.
unsafe fn sample_heap() -> bool {
    let mut r: HealthRaw = core::mem::zeroed();
    if !read_raw(&mut r) || !walk_raw(&mut r) || r.flags & RAW_HEAP == 0 {
        return false;
    }
    heap_sample().record(r.heap_total, r.heap_free, r.heap_largest, r.flags & RAW_BAD != 0, clock());
    true
}

/// The one heap walk of the boot, after the modules have loaded: the sample and the corrupt latch are valid from the start, whether or not a debug log sink makes the watch
/// walk. Task context.
pub(crate) unsafe fn sample_heap_at_boot() {
    sample_heap();
}

/// Import `dkrt_heap_refresh`: walk the firmware heap again for a display (the CAPACITY command, the menu's MEMORY page) unless a walk, whoever made it, is less than half a
/// second old (the contract of `dkrt_health`). The capacity report itself never walks: it shows the latest sample. UI or mailbox task.
#[no_mangle]
pub unsafe extern "C" fn dkrt_heap_refresh() {
    init_once();
    if heap_sample().due(clock()) {
        sample_heap();
    }
}

/// core/health's measurement into `r`: `false` when the image has no core/health or it answers without its magic.
unsafe fn read_raw(r: &mut HealthRaw) -> bool {
    #[cfg(test)]
    if let Some(done) = fake_links::read(r) {
        return done;
    }
    if health_fn(health_read) == 0 {
        return false;
    }
    let read: unsafe extern "C" fn(*mut HealthRaw) = core::mem::transmute(health_fn(health_read));
    read(r);
    r.magic == RAW_MAGIC
}

/// core/health's heap walk into `r` (bounded, under the firmware's mutex): `false` when the image has no walk.
unsafe fn walk_raw(r: &mut HealthRaw) -> bool {
    #[cfg(test)]
    if let Some(done) = fake_links::walk(r) {
        return done;
    }
    if health_fn(health_heap) == 0 {
        return false;
    }
    let heap: unsafe extern "C" fn(*mut HealthRaw) = core::mem::transmute(health_fn(health_heap));
    heap(r);
    true
}

/// Is `core/health` in the image?
pub fn health_present() -> bool {
    health_fn(health_read) != 0
}

/// Fill `out` (a `DkrtHealth`): the measurements of core/health (CPU idle counter, the DSP's block cycle count, the heap) with the
/// runtime's arena and DSP area. Heap figures come from walking the firmware's free lists (bounded, under its mutex): ask about twice
/// a second at most. Without core/health the flag `HEALTH_MODULE` is 0 and only the arena and DSP area are filled. Task context.
#[no_mangle]
pub unsafe extern "C" fn dkrt_health(out: *mut DkrtHealth) {
    init_once();
    dkrt_health_light(&mut *out, true);
    store::figures(&mut *out);
    (*out).card_sectors = crate::platform::PLATFORM.card_sectors();
    (*out).card_state = crate::card::state();
    let g = crate::storage::card_guard::stats(&crate::platform::PLATFORM);
    (*out).guard_refused_writes = g.refused_writes;
    (*out).guard_refused_erases = g.refused_erases;
}



/// `dkrt_health` without the store figures (which can read the card) and, when `walk_heap` is false, without the heap walk: what the log's
/// snapshot uses. The store figures are left 0 and `HEALTH_STORE` clear.
pub unsafe fn dkrt_health_light(o: &mut DkrtHealth, walk_heap: bool) {
    let s = st();
    let (afree, alargest) = arena::stats();
    o.magic = HEALTH_MAGIC;
    o.version = 5;
    o.flags = 0;
    if crate::memory::runtime_memory().state() != crate::memory::MemoryState::Sound {
        o.flags |= HEALTH_MEMORY_DAMAGED;
    }
    o.arena_total = arena::size();
    o.arena_free = afree;
    o.arena_largest = alargest;
    let area = hooks::dsp_area();
    o.dsp_area_total = area.total;
    if !has_dsp() {
        o.flags |= HEALTH_NO_DSP;
    }
    o.dsp_area_free = area.free;
    o.dsp_area_largest = area.largest;
    let p = crate::platform::profile();
    o.dsp_period = p.dsp_block_cycles;
    o.store_total = if p.has_store { store::layout().limit() / 2 } else { 0 };
    let mut r: HealthRaw = core::mem::zeroed();
    if !read_raw(&mut r) {
        return;
    }
    let mut fl = o.flags | HEALTH_MODULE;
    o.blocks = r.blocks;
    o.windows = r.windows;
    o.idle_win = r.idle_win;
    o.idle_ref = r.idle_ref;
    // load = 100 % - the window's idle iterations as a share of the best window; valid from the second window, when the reference
    // is a window with the loop running
    if r.flags & RAW_WINDOW != 0 && r.windows >= 3 && r.idle_ref >= 1000 {
        let share = r.idle_win / (r.idle_ref / 1000);
        o.cpu_x10 = 1000u32.saturating_sub(share.min(1000));
        fl |= HEALTH_CPU;
    }
    if p.has_dsp && r.flags & RAW_WINDOW != 0 && r.dsp_n != 0 {
        o.dsp_avg = r.dsp_avg;
        o.dsp_max = r.dsp_max;
        let period = p.dsp_block_cycles.max(1);
        o.dsp_avg_x10 = (r.dsp_avg.min(period * 4) * 1000) / period;
        o.dsp_max_x10 = (r.dsp_max.min(period * 4) * 1000) / period;
        fl |= HEALTH_DSP;
    }
    if walk_heap && walk_raw(&mut r) && r.flags & RAW_HEAP != 0 {
        o.heap_total = r.heap_total;
        o.heap_free = r.heap_free;
        o.heap_largest = r.heap_largest;
        o.heap_allocs = r.heap_allocs;
        o.heap_free_blocks = r.heap_free_blocks;
        fl |= HEALTH_HEAP;
        if r.flags & RAW_CUT != 0 {
            fl |= HEALTH_HEAP_CUT;
        }
        heap_sample().record(r.heap_total, r.heap_free, r.heap_largest, r.flags & RAW_BAD != 0, clock());
    }
    // a heap found bad stays bad for the boot: a light report (no walk) carries the flag too
    if heap_sample().bad() {
        fl |= HEALTH_HEAP_BAD;
    }
    o.flags = fl;
}

/// `dk_debug_heap` out[0], bit 0: the walk stopped at its bound (the free figure is a lower bound).
const HEAP_CUT: u32 = 1;
/// `dk_debug_heap` out[0], bit 1: the free lists looked corrupt (the walk stopped).
const HEAP_BAD: u32 = 2;

/// The three words of `dk_debug_heap` (flags, free, largest) from a health report, or `None` when the report has no heap figures.
fn heap_words(h: &DkrtHealth) -> Option<[u32; 3]> {
    if h.flags & HEALTH_HEAP == 0 {
        return None;
    }
    let cut = if h.flags & HEALTH_HEAP_CUT != 0 { HEAP_CUT } else { 0 };
    let bad = if h.flags & HEALTH_HEAP_BAD != 0 { HEAP_BAD } else { 0 };
    Some([cut | bad, h.heap_free, h.heap_largest])
}

/// Import `dk_debug_heap`: the firmware heap's free and largest free bytes from core/health's walk (`dkrt_health_light` with the walk), 3 words to `out`.
/// `E_NOT_FOUND` when the image has no core/health or the walk gave no figures: `out` is not written. UI task.
pub(crate) unsafe extern "C" fn debug_heap(out: *mut u32) -> i32 {
    init_once();
    let mut h: DkrtHealth = core::mem::zeroed();
    dkrt_health_light(&mut h, true);
    let Some(w) = heap_words(&h) else { return E_NOT_FOUND };
    let mut i = 0;
    while i < 3 {
        core::ptr::write_volatile(out.add(i), w[i]);
        i += 1;
    }
    0
}

#[cfg(test)]
mod fake_links;
#[cfg(test)]
mod tests;

//! The module arena: first fit over an address-ordered free list with coalescing on free. Blocks are 16-byte aligned
//! (the ColdFire cache line). A block starts with a 16-byte header: word 0 the block size (header included, a multiple
//! of 16), word 1 the next free block while free or `USED` while allocated. The arena hands out and takes back device
//! addresses (`DevAddr`); the words of the list hold device addresses too, and the walk reads and writes them as plain
//! words through `DevAddr::ptr` and `of_ptr` (plain, not `mem::read32`: the arena is ordinary RAM that only this module
//! touches, and a volatile read would keep the compiler from combining the free list's reads).

use crate::{memory::runtime_memory, platform::st};
use dkrt_sdk::ARENA_BYTES;
use core::ptr::null_mut;
use dkrt_abi::dev_addr::DevAddr;

const HDR: u32 = dkneeds::ARENA_HDR;
const USED: u32 = 0xa110_c8ed;

/// The block header at the device address `a` (null for 0).
#[inline(always)]
unsafe fn block(a: u32) -> *mut u32 {
    DevAddr::new(a).ptr()
}

/// The device address of the block header `b` (0 for null).
#[inline(always)]
unsafe fn addr(b: *mut u32) -> u32 {
    DevAddr::of_ptr(b).get()
}

/// The arena's first byte and the end of its last: `RuntimeMemory`'s block (16-byte aligned, the one owner of the bounds); both 0 before a claim. The `lo` and `hi` words of
/// `State::arena` are no longer written or read: they stay 0 because `State`'s layout is part of the service ABI (a change would rebuild every service); nothing may read them.
pub(crate) fn bounds() -> (u32, u32) {
    let (base, len) = runtime_memory().arena();
    (base.get(), base.get() + len)
}

/// The bytes of the arena (0 before a claim).
pub(crate) fn size() -> u32 {
    let (lo, hi) = bounds();
    hi - lo
}

/// Set up the free list over the arena `RuntimeMemory` claimed: one free block. Without a claim the arena is empty and `alloc` finds nothing.
pub unsafe fn init() {
    let s = st();
    let (lo, hi) = bounds();
    if lo == hi {
        s.arena.free_head = 0;
        return;
    }
    let b = block(lo);
    *b = hi - lo;
    *b.add(1) = 0;
    s.arena.free_head = lo;
}

/// A block of at least `n` bytes, 16-byte aligned; `NULL` when none fits.
pub unsafe fn alloc(n: u32) -> DevAddr {
    // dk_alloc runs in any task: the free list walk is one critical section (the mask nests).
    let sr = crate::platform::irq_mask();
    let a = alloc_walk(n);
    crate::platform::irq_restore(sr);
    DevAddr::of_ptr(a)
}

unsafe fn alloc_walk(n: u32) -> *mut u8 {
    let s = st();
    if n == 0 || n > ARENA_BYTES as u32 {
        return null_mut();
    }
    let mut need = ((n + 15) & !15) + HDR;
    let mut prev: *mut u32 = null_mut();
    let mut cur = block(s.arena.free_head);
    while !cur.is_null() {
        let sz = *cur;
        let next = *cur.add(1);
        if sz >= need {
            let rem = sz - need;
            let replacement = if rem >= 2 * HDR {
                let nb = block(addr(cur) + need);
                *nb = rem;
                *nb.add(1) = next;
                addr(nb)
            } else {
                need = sz;
                next
            };
            if prev.is_null() {
                s.arena.free_head = replacement;
            } else {
                *prev.add(1) = replacement;
            }
            *cur = need;
            *cur.add(1) = USED;
            return (cur as *mut u8).add(HDR as usize);
        }
        prev = cur;
        cur = block(next);
    }
    null_mut()
}

/// Return a block. An address that is not a live block of this arena is ignored; returns whether it was freed.
pub unsafe fn free(p: DevAddr) -> bool {
    let sr = crate::platform::irq_mask();
    let freed = free_walk(p.get());
    crate::platform::irq_restore(sr);
    freed
}

unsafe fn free_walk(a: u32) -> bool {
    let s = st();
    let (lo, hi) = bounds();
    if lo == hi || a < lo + HDR || a >= hi || a & 15 != 0 {
        return false;
    }
    let h = block(a - HDR);
    if *h.add(1) != USED {
        return false;
    }
    let size = *h;
    let mut prev: *mut u32 = null_mut();
    let mut cur = block(s.arena.free_head);
    while !cur.is_null() && addr(cur) < addr(h) {
        prev = cur;
        cur = block(*cur.add(1));
    }
    *h.add(1) = addr(cur);
    // merge with the next block
    if !cur.is_null() && addr(h) + size == addr(cur) {
        *h = size + *cur;
        *h.add(1) = *cur.add(1);
    }
    // merge with the previous block
    if !prev.is_null() && addr(prev) + *prev == addr(h) {
        *prev += *h;
        *prev.add(1) = *h.add(1);
    } else if prev.is_null() {
        s.arena.free_head = addr(h);
    } else {
        *prev.add(1) = addr(h);
    }
    true
}

/// Whether `p` is a live (allocated) block of this arena.
#[cfg(test)]
pub(crate) unsafe fn is_live(p: DevAddr) -> bool {
    let (lo, hi) = bounds();
    let a = p.get();
    a >= lo + HDR && a < hi && *block(a - HDR).add(1) == USED
}

/// (total free bytes, largest free block) in payload bytes.
pub unsafe fn stats() -> (u32, u32) {
    let s = st();
    let mut total = 0;
    let mut largest = 0;
    let mut cur = block(s.arena.free_head);
    while !cur.is_null() {
        let sz = *cur;
        total += sz;
        if sz > largest {
            largest = sz;
        }
        cur = block(*cur.add(1));
    }
    (total, if largest > HDR { largest - HDR } else { 0 })
}

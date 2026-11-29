use super::Placer;
use crate::memory::{MemorySource, RuntimeMemory};
use dkrt_abi::dev_addr::DevAddr;
use dkrt_sdk::syspkg::body::{relocate, BodyHeader, HEADER_BYTES};
use dkrt_sdk::{E_FORMAT, E_NOMEM, E_TOO_BIG};

/// The placer of the device: the package body goes to the package block, which `begin` claims from the `RuntimeMemory` it is handed once it has read the body header and so knows the
/// package's need (`placed_bytes`); the block is outside the module arena and stays for the whole boot. The placer holds no memory and no constant of a block's size and makes
/// no choice between kinds of memory (the memory's source does). The body is placed as it is read (body header, image, relocation table); `finish` relocates the image
/// where it lies, clears the bss after it (over the relocation table, which has done its work) and flushes both caches over the block. The image starts at `HEADER_BYTES` (32)
/// from the block, which is 16-byte aligned, so the image is aligned as its header asks. A body whose header does not read is `E_FORMAT`, one that needs more than 4 GiB
/// `E_TOO_BIG`, and a memory that has no block for it `E_NOMEM` (stage 1: the memory cause, not a damaged file): nothing is written in any case. `S` is the memory's source: the
/// device's `DeviceSource`, a fake in a test.
pub struct PackagePlacer<S: MemorySource> {
    block: DevAddr,
    header: Option<BodyHeader>,
    source: core::marker::PhantomData<S>,
}

impl<S: MemorySource> PackagePlacer<S> {
    pub const fn new() -> PackagePlacer<S> {
        PackagePlacer { block: DevAddr::NULL, header: None, source: core::marker::PhantomData }
    }

    /// The block the package was placed in, `[lo, hi)`: from the block start to the end of what `begin` asked for, rounded to 16 bytes. `None` before `begin`
    /// succeeded and after `abandon`.
    pub fn extent(&self) -> Option<(u32, u32)> {
        let h = self.header?;
        let bytes = ((h.placed_bytes() as u32) + 15) & !15;
        Some((self.block.get(), self.block.get() + bytes))
    }

    /// The device address of the image start (the base the package is relocated to); null before `begin` succeeded.
    fn base(&self) -> DevAddr {
        if self.block.is_null() {
            DevAddr::NULL
        } else {
            self.block.add(HEADER_BYTES as u32)
        }
    }
}

impl<S: MemorySource> Placer for PackagePlacer<S> {
    type Memory = RuntimeMemory<S>;

    fn begin(&mut self, size: u32, head: &[u8], memory: &mut RuntimeMemory<S>) -> Result<(), i32> {
        let h = BodyHeader::peek(head, size).map_err(|_| E_FORMAT)?;
        let need = u32::try_from(h.placed_bytes()).map_err(|_| E_TOO_BIG)?;
        // SAFETY: stage 1 runs in the boot task, which owns the claim.
        let block = unsafe { memory.claim_package(need) }
            .map_err(|refusal| {
                unsafe { refusal.report() };
                E_NOMEM
            })?
            .base();
        self.block = block;
        self.header = Some(h);
        // the one owner of the placed size: the capacity report reads it from the state
        unsafe { crate::platform::st().package_bytes = need };
        Ok(())
    }

    fn write(&mut self, offset: u32, bytes: &[u8]) {
        // SAFETY: `begin` reserved `placed_bytes`, which is at least the body's size, and stage 1 writes inside the body.
        unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), self.block.add(offset).ptr::<u8>(), bytes.len()) }
    }

    fn abandon(&mut self) {
        self.block = DevAddr::NULL;
        self.header = None;
        unsafe { crate::platform::st().package_bytes = 0 };
    }

    fn finish(&mut self) -> Result<DevAddr, i32> {
        let h = self.header.ok_or(E_FORMAT)?;
        let base = self.base();
        let image_len = h.image as usize;
        // SAFETY: the block holds `placed_bytes` bytes, written by `write`; the image and the relocation table do not overlap, and the bss lies after the image in the block.
        unsafe {
            let image = core::slice::from_raw_parts_mut(base.ptr::<u8>(), image_len);
            let table = core::slice::from_raw_parts(base.add(h.image).ptr::<u8>() as *const u8, 4 * h.relocs as usize);
            relocate(image, table, base.get()).map_err(|_| E_FORMAT)?;
            core::ptr::write_bytes(base.add(h.image).ptr::<u8>(), 0, h.bss as usize);
            crate::platform::flush(self.block.get(), h.placed_bytes() as u32);
        }
        Ok(base.add(h.entry))
    }
}

#[cfg(test)]
mod tests;

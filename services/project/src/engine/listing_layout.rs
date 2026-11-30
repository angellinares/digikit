//! Where the firmware's project listing keeps a slot record in its `MmcFs` object (finding 110, `cf.project.fn.mmcfs` in ports/fw/project.toml).
use super::env::{stable_record, SlotRecord};

/// The highest slot of the listing (0x80 is the live mirror).
const SLOT_MAX: u32 = 0x80;
/// A record is 0x1c bytes in every firmware build: byte 0 is nonzero when the slot exists, the 16 name bytes are at +8, the save stamp (big-endian u32) at +0x18.
const REC_SIZE: usize = 0x1c;
const REC_NAME: usize = 8;
const REC_STAMP: usize = 0x18;

/// The listing of one firmware build. Only where the first record sits differs between builds (`cf.project.value.rec_base` of the port file); the record is the same.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ListingLayout {
    rec_base: usize,
}

impl ListingLayout {
    pub const fn new(rec_base: usize) -> ListingLayout {
        ListingLayout { rec_base }
    }

    /// The record of `slot` in the `MmcFs` object at `fs`, read with `byte` (one memory byte). The firmware refreshes it without a lock the service can take, so it is read twice
    /// and used only when both reads agree ([`stable_record`]). `None` for a slot above 0x80, a slot that does not exist and a torn read.
    pub fn record(&self, fs: usize, slot: u32, byte: impl Fn(usize) -> u8) -> Option<SlotRecord> {
        if slot > SLOT_MAX {
            return None;
        }
        let r = fs + self.rec_base + slot as usize * REC_SIZE;
        stable_record(|| {
            if byte(r) == 0 {
                return None;
            }
            let mut name = [0u8; 16];
            for (i, b) in name.iter_mut().enumerate() {
                *b = byte(r + REC_NAME + i);
            }
            let mut stamp = [0u8; 4];
            for (i, b) in stamp.iter_mut().enumerate() {
                *b = byte(r + REC_STAMP + i);
            }
            Some(SlotRecord {
                name,
                stamp: u32::from_be_bytes(stamp),
            })
        })
    }
}

#[cfg(test)]
mod tests;

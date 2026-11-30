//! The packed voices that wait for the host: one buffer for each installation slot, so a module's payload is copied when it stages (as
//! the DSP path copies each payload into its own buffer at reserve) and the host takes them one at a time, in load order.
use super::host::PAYLOAD_BYTES;
use super::INSTALLATIONS;

pub(super) struct Payloads {
    bytes: [[u8; PAYLOAD_BYTES]; INSTALLATIONS],
    len: [usize; INSTALLATIONS],
}

impl Payloads {
    /// By value (the buffers are 66 KiB): for `PeerVoices::absent` only.
    pub(super) fn new() -> Self {
        Self {
            bytes: [[0; PAYLOAD_BYTES]; INSTALLATIONS],
            len: [0; INSTALLATIONS],
        }
    }

    /// Sets the lengths at `at` and leaves the bytes where they are (the caller zero filled them): no buffer is built or copied.
    ///
    /// # Safety
    /// As `PeerVoices::init_in`.
    pub(super) unsafe fn init_in(at: *mut Self) {
        core::ptr::addr_of_mut!((*at).len).write([0; INSTALLATIONS]);
    }

    /// Copies `voice` (at most `PAYLOAD_BYTES`, checked by the caller) into the buffer of `slot`.
    pub(super) fn store(&mut self, slot: usize, voice: &[u8]) {
        self.bytes[slot][..voice.len()].copy_from_slice(voice);
        self.len[slot] = voice.len();
    }

    pub(super) fn get(&self, slot: usize) -> &[u8] {
        &self.bytes[slot][..self.len[slot]]
    }
}

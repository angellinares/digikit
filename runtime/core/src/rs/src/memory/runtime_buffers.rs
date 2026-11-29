//! `RuntimeBuffers`: the source of the runtime's own buffers a device file names (`[memory] runtime_buffers`). Runtime-private: it is a word beside the device object, not a field of
//! `DeviceProfile`, so the service ABI does not carry it.

/// The word of the device object (`dkrt_runtime_buffers`) as a choice. Compared, never matched: on a ColdFire a dense `match` becomes a PC-relative jump table, which is not ColdFire code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RuntimeBuffers {
    /// The runtime's bss in `cf.expansion` (today's layout).
    Static,
    /// One block of the firmware's heap, claimed once at boot and never freed.
    Heap,
}

/// The word of `[memory] runtime_buffers = "heap"`; any other word is the static reserve.
const HEAP_WORD: u32 = 1;

impl RuntimeBuffers {
    pub(crate) fn from_word(word: u32) -> RuntimeBuffers {
        if word == HEAP_WORD {
            RuntimeBuffers::Heap
        } else {
            RuntimeBuffers::Static
        }
    }
}

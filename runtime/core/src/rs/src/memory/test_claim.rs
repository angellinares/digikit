//! What a host test may do with the runtime's memory that the boot alone does in the runtime: claim it from a source it chooses and give it back.

use super::runtime_memory::owner;
use super::source::MemorySource;
use super::{MemoryRefusal, StaticReserve};

/// Back to unclaimed.
pub(crate) fn release() {
    unsafe { owner().release() }
}

/// The boot's claim over the static reserve (a device whose file says "static"), after a release.
pub(crate) fn claim_static() {
    release();
    unsafe { owner().claim(&mut StaticReserve::new()).expect("the static reserve has the runtime's block") }
}

/// A claim over `source`, after a release.
pub(crate) fn claim_from_source<S: MemorySource>(source: &mut S) -> Result<(), MemoryRefusal> {
    release();
    unsafe { owner().claim(source) }
}

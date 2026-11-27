//! DspHost v1: the one table a platform host publishes for the DSP it offers. C side:
//! `sdk/include/dk/host/dsp_host.h`, which has the rules. A host publishes the `[[info]]` table
//! named [`NAME`]; a service reads it with [`DspHost::from_info`] and takes the parts it needs.

mod host;
mod kind;
mod name;
mod table;

pub use host::DspHost;
pub use kind::Kind;
pub use name::{NAME, NAME_HASH};
pub use table::{KIND_PEER, KIND_SHARC, MAGIC, MAJOR, MINOR};

#[cfg(test)]
mod tests;

//! SampleStore v1: the table of a platform host that keeps sample PCM for the voices it plays. C side:
//! `sdk/include/dk/host/sample_store.h`, which has the rules. A host offers it as the `samples` part of
//! its `dsp_host` table (`crate::dsp_host`); the samples service reads it with `DspHost::samples`.

mod store;
mod table;

pub use store::SampleStore;
pub use table::{FLAG_STEREO, MAGIC, MAJOR, MINOR};

#[cfg(test)]
mod tests;

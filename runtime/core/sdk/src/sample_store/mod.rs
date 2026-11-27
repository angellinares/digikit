//! SampleStore v1: the table of a platform host that keeps sample PCM for the voices it plays. C side:
//! `sdk/include/dk/host/sample_store.h`, which has the rules. A host publishes the `[[info]]` table
//! named [`NAME`]; the samples service reads it with [`SampleStore::from_info`].

mod name;
mod store;
mod table;

pub use name::{NAME, NAME_HASH};
pub use store::SampleStore;
pub use table::{FLAG_STEREO, MAGIC, MAJOR, MINOR};

#[cfg(test)]
mod tests;

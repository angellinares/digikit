//! The service contract of the runtime-contract plan (docs/plans/runtime-contract-and-lifecycle.md, section 6): what a service implements and the C ABI row
//! the core finds its parts through. The runtime drives a loaded service file's `ProviderRow` (RC3); no file here is part of the service ABI fingerprint
//! (`SVC_ABI_FILES`): a part table is versioned by its `PartRef`.
//!
//! - `contract`: [`Provider`], the lifecycle of one service object.
//! - `parts`: the optional parts [`Records`], [`DspPart`], [`ProcessorPart`], [`Ticker`], [`Query`], [`Describe`], [`State`], [`Payloads`].
//! - `step`: [`Step`], the answer of a call that may take more than one UI pass.
//! - `tables`: the function table of each part, version 1, built from an owner object with generic thunks.
//! - `handle`: [`ProviderHandle`], a row resolved against the versions the core knows, with its instance: the calls of the core.
//! - `consumer`: [`Consumer`] and [`ConsumerId`], what `attach` and `detach` receive.
//! - `declarations`: [`Declarations`], what `declare` reports to the core.
//! - `row`: [`ProviderRow`], [`PartRef`] (plain C data) and [`check`], the only way to read a row from a file ([`CheckedRow`]).
//! - `status`, `word_sink`: the result code and the output buffer of the calls above.

mod consumer;
mod contract;
mod declarations;
mod enter;
mod handle;
mod parts;
mod row;
mod status;
mod step;
mod tables;
mod word_sink;

pub use consumer::{Consumer, ConsumerId, Records as ConsumerRecords};
pub use contract::Provider;
pub use declarations::{Declarations, Limit, MAX_ENTRIES, MAX_RESOURCES};
pub use enter::{Enter, Plain};
pub use handle::ProviderHandle;
pub use parts::{
    Describe, DspPart, Payloads, ProcessorPart, Query, Records, Reentry, State, Ticker,
};
pub use row::{
    check, name_hash, CheckedRow, PartLookup, PartRef, ProviderRow, PART_DESCRIBE, PART_DSP,
    PART_LIFECYCLE, PART_PAYLOADS, PART_PROCESSOR, PART_QUERY, PART_RECORDS, PART_STATE, PART_TICK,
    PROVIDER_ABI,
};
pub(crate) use status::code;
pub use status::Status;
pub(crate) use step::step_code;
pub use step::Step;
pub use tables::*;
pub use word_sink::WordSink;

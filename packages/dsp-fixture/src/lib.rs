//! Prepared emulator fixtures for DSP target auditions: one private emulator per run, built from a content-keyed card,
//! with scoped RPC, audio capture and publishing into the run's reserved folder.

mod base64;
mod boot;
mod capture;
mod card;
mod check_takes;
mod checkout;
mod fixture;
mod fixtures;
mod prepare;
mod protocol;
mod publish;
mod rpc;
mod scenario;
mod slot;
mod spec;

pub use capture::EmulatorCapture;
pub use check_takes::check_takes_json;
pub use checkout::{REPORT_LIMIT, require_directory, runs_directory, valid_module_id};
pub use fixtures::Fixtures;
pub use protocol::handle_request;
pub use rpc::call_method;
pub use scenario::{TargetScenario, target_scenarios};
pub use spec::{FixtureInfo, FixturePhase, ReleaseInfo, RunInfo};

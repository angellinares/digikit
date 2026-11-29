//! Offline module checks and listening comparisons for Workbench and its CLI.

mod audio;
mod baseline;
mod cases;
mod context;
mod fingerprint;
mod format;
mod fx;
mod listening;
mod machine;
mod output;
mod placement;
mod preview;
mod progress;
mod py_random;
mod report;
mod source;
mod spectrum;
mod takes;

pub use preview::render_configured_ab;
pub use progress::{CasePlan, Progress, ProgressSink, Stage};
pub use report::{Attachments, Format, QualityRun, run_checks, write_report};
pub use source::QualityModule;
pub use takes::{CheckResult, TAKE_RATE, Take, check_takes};

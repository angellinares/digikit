//! VoiceHost v1: the table of a platform host that plays a digikit machine voice on a track. C side:
//! `sdk/include/dk/host/voice_host.h`, which has the rules. A host offers it as the `voices` part of
//! its `dsp_host` table (`crate::dsp_host`); the machines service reads it with `DspHost::voices`.

mod host;
mod install;
mod install_step;
mod name;
mod stats;
mod step;
mod table;

pub use host::VoiceHost;
pub use install::Install;
pub use install_step::InstallStep;
pub use name::{NAME, NAME_HASH};
pub use stats::Stats;
pub use step::Step;
pub use table::{FLAG_STEREO, MAGIC, MAJOR, MINOR, RANGES};

#[cfg(test)]
mod tests;

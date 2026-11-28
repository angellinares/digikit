//! What a fixture is and what a phase needs from it.
use std::path::PathBuf;

use digi_coupled::AudioOptions;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum FixturePhase {
    Selected,
    Baseline,
}

#[derive(Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FixtureKind {
    Machine,
    Fx,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureInfo {
    pub(crate) run: String,
    pub(crate) folder: PathBuf,
    pub(crate) kind: FixtureKind,
    pub(crate) os: String,
    pub(crate) sample_pool: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) send_script: Option<String>,
}

#[derive(Serialize)]
pub struct ReleaseInfo {
    pub(crate) folder: PathBuf,
    /// An opener was still inside the folder when the wait expired.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) pending: bool,
}

/// What a phase needs and a fixture never changes.
pub(crate) struct Spec {
    pub(crate) root: PathBuf,
    pub(crate) module: String,
    pub(crate) device: String,
    pub(crate) version: String,
    pub(crate) kind: FixtureKind,
    pub(crate) sample_pool: bool,
    pub(crate) stock: PathBuf,
    pub(crate) stock_sha: String,
    pub(crate) audio: AudioOptions,
}

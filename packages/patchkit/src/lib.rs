//! patchkit: firmware modules for Digitakt II and Digitone II.
//!
//! One implementation for the command line and the browser (`wasm32`). It does everything at patch time:
//! `.syx` decode and encode, aPLib pack, HMAC seal, port lockfiles, linking, apply, verify. Toolchains
//! and firmware databases are used only when modules and ports are built (Python, `tools/patchkit/pk_*.py`).

/// A hash of this crate's sources (build.rs): a cache of patched images keys on it.
pub const SRC_ID: &str = env!("PATCHKIT_SRC_ID");

#[macro_use]
pub mod error;
pub mod aplib;
pub mod devdata;
pub mod devgen;
pub mod firmware;
pub mod flash;
pub mod flash_rpc;
pub mod fwgen;
pub mod imageid;
pub mod syx;

pub use error::{Error, Result};
pub mod abigen;
pub mod addrmap;
pub mod apply;
pub mod bootrom;
#[cfg(not(target_arch = "wasm32"))]
pub mod budget_cli;
pub mod build;
#[cfg(not(target_arch = "wasm32"))]
pub mod catalog_check;
#[cfg(not(target_arch = "wasm32"))]
pub mod coverage_cli;
pub mod dkm;
pub mod dkm_identity;
pub mod dkmdsp;
pub mod dkmod;
pub mod dkmsynth;
pub mod dko;
pub mod dsp;
pub mod dspscan;
pub mod explain;
pub mod expr;
pub mod fit;
#[cfg(not(target_arch = "wasm32"))]
pub mod fixture_card;
pub mod fwnames;
pub mod link;
pub mod live;
pub mod major3;
pub mod modgen;
pub mod module;
pub mod module_summary;
pub mod objdiff;
pub mod owners;
pub mod pack;
pub mod peer_voice;
pub mod port;
pub mod portfile;
pub mod preflight;
pub mod prim;
pub mod protect;
pub mod record;
#[cfg(all(feature = "record-rules", not(target_arch = "wasm32")))]
pub mod record_rules;
pub mod records_cli;
pub mod register;
#[cfg(not(target_arch = "wasm32"))]
pub mod row_layout;
pub mod sdkgen;
pub mod service_decl;
pub mod service_record;
pub mod service_resource;
#[cfg(not(target_arch = "wasm32"))]
pub mod services;
#[cfg(not(target_arch = "wasm32"))]
pub mod size_cli;
#[cfg(not(target_arch = "wasm32"))]
pub mod svccheck;
pub mod syspkg;
pub mod typed;
pub mod uses;
pub mod verify;
pub mod wasm;
#[cfg(not(target_arch = "wasm32"))]
pub mod wire_cli;

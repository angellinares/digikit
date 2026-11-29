//! `.dkmod`: a module's source package, the unit people share (docs/plans/module-distribution.md).
//!
//! A deterministic zip of the module folder without `build/`, plus a top-level `package.toml` that lists the sha256 of every file and,
//! for a module with a Workbench page, the prebuilt page bundle `page/index.js`. One implementation for the command line (`patchkit dkmod`)
//! and the browser (`pk_dkmod_read` of `patchkit.wasm`).

mod archive;
#[cfg(not(target_arch = "wasm32"))]
mod cli;
#[cfg(not(target_arch = "wasm32"))]
mod folder;
mod pack;
mod package;
mod unpack;

#[cfg(not(target_arch = "wasm32"))]
pub use cli::run;
#[cfg(not(target_arch = "wasm32"))]
pub use folder::{module_files, write_module};
pub use pack::pack;
pub use package::{PACKAGE, PAGE, PackageManifest};
pub use unpack::Dkmod;

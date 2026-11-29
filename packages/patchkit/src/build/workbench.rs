//! The public settings of a module, from `workbench.toml`: `Schema` is the checked declaration; the descriptor bytes, the C header and
//! the TypeScript file are made from it (docs/plans/workbench-module-ui.md "Typed public settings").

mod apply;
mod c_header;
mod declaration;
mod descriptor;
#[cfg(test)]
pub(crate) mod fixture;
mod generated;
mod header;
mod ident;
mod kind;
mod label;
mod schema;
mod setting;
mod ts_file;
mod ts_schema;

pub(super) use header::Header;

/// The least runtime for the descriptor of the `workbench.toml` in `moddir` (0 when there is none or it is version 1).
pub(super) fn runtime_floor(
    moddir: &std::path::Path,
    id: &str,
    name: Option<&str>,
) -> crate::error::Result<u32> {
    Ok(schema::Schema::read(moddir, id, name)?.map_or(0, |schema| schema.runtime_floor()))
}

/// The descriptor bytes of the `workbench.toml` in `moddir` (`None` when there is none).
pub(super) fn descriptor(
    moddir: &std::path::Path,
    id: &str,
    name: Option<&str>,
) -> crate::error::Result<Option<Vec<u8>>> {
    Ok(schema::Schema::read(moddir, id, name)?.map(|schema| schema.descriptor().to_vec()))
}
pub use generated::{Generated, generate};
pub use ts_file::TsFile;

/// The name of the generated settings header.
pub(crate) const DESCRIPTOR_HEADER: &str = "workbench_descriptor.h";

//! What the build makes from a module's Workbench declaration: the C headers (`workbench_descriptor.h` from `workbench.toml`, `workbench_queries.h` and
//! `.c` from `workbench/*.proto`), the least runtime they need and the digest that keys the module build on them. The native build writes the files to a
//! temporary include folder (`Header`); the browser and the desktop app, which compile a `.dkmod` in memory, ask for them through `patchkit.wasm`.

use super::c_header::CHeader;
use super::schema::{Schema, declares_queries};
use crate::build::module_files::ModuleFiles;
use crate::build::wire::{self, Queries};
use crate::error::*;
use sha2::{Digest, Sha256};

pub struct Generated {
    /// Name and text of each generated file, descriptor header first.
    pub files: Vec<(String, String)>,
    /// The least runtime the descriptor and the queries need (0: any).
    pub runtime_floor: u32,
    /// The binary descriptor of `workbench.toml`, which the protected-window check leaves out of its scan (`None` without a declaration).
    pub descriptor: Option<Vec<u8>>,
    /// The name of the generated query source, which is compiled with the module's first ColdFire C object (`None` without queries).
    pub query_source: Option<String>,
    /// Hashes the declaration and the generated text (not where they are written): the part of the build key the declaration adds.
    pub digest: [u8; 32],
}

/// The generated files of the module whose files are `files`; `None` when it has neither `workbench.toml` nor `workbench/*.proto`. `options` gives the text of
/// `dk/options.proto` (asked only for a module with queries); `name` is `[module] name`.
pub fn generate(
    files: &dyn ModuleFiles,
    options: &dyn Fn() -> Result<String>,
    id: &str,
    name: Option<&str>,
) -> Result<Option<Generated>> {
    let schema = Schema::read_files(files, id, name)?;
    let queries = if declares_queries(files) {
        Queries::read_files(files, &options()?)?
    } else {
        None
    };
    if schema.is_none() && queries.is_none() {
        return Ok(None);
    }
    let mut out = vec![];
    // The temporary include location varies between calls. Hash the declaration and generated content only.
    let mut digest = Sha256::new();
    let mut runtime_floor = 0;
    let mut descriptor = None;
    if let Some(schema) = &schema {
        let header = CHeader::render(schema);
        digest.update(schema.source().as_bytes());
        digest.update(b"\0");
        digest.update(header.as_bytes());
        out.push((super::DESCRIPTOR_HEADER.to_string(), header));
        runtime_floor = schema.runtime_floor();
        descriptor = Some(schema.descriptor().to_vec());
    }
    let mut query_source = None;
    if let Some(queries) = &queries {
        out.push((wire::HEADER.to_string(), queries.header().to_string()));
        out.push((wire::SOURCE.to_string(), queries.source().to_string()));
        query_source = Some(wire::SOURCE.to_string());
        digest.update(b"\0queries");
        digest.update(queries.digest());
        runtime_floor = runtime_floor.max(crate::sdkgen::workbench_queries_runtime());
    }
    Ok(Some(Generated {
        files: out,
        runtime_floor,
        descriptor,
        query_source,
        digest: digest.finalize().into(),
    }))
}

#[cfg(test)]
mod tests;

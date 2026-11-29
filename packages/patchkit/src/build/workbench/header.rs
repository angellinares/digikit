//! The temporary include directory that holds the generated `workbench_descriptor.h` (the settings) and the generated query files
//! (`workbench_queries.h` and `.c`) during a build, and the digest that keys the object cache on them.

use super::generated::generate;
use crate::build::module_files::DirFiles;
use crate::build::toolchain::TempDir;
use crate::build::wire;
use crate::error::*;
use std::path::{Path, PathBuf};

pub(in crate::build) struct Header {
    include: TempDir,
    digest: [u8; 32],
    queries: Option<PathBuf>,
}

impl Header {
    /// The generated files of the module in `moddir`: its settings (`workbench.toml`) and its queries (`workbench/*.proto`); `None` when it
    /// has neither. `root` is the repository.
    pub(in crate::build) fn read(
        root: &Path,
        moddir: &Path,
        id: &str,
        name: Option<&str>,
    ) -> Result<Option<Self>> {
        let options = || {
            let path = root.join("sdk/proto").join(wire::OPTIONS_PROTO);
            std::fs::read_to_string(&path).map_err(|e| err!("{}: {e}", path.display()))
        };
        let Some(generated) = generate(&DirFiles(moddir), &options, id, name)? else {
            return Ok(None);
        };
        let include = TempDir::new("pk-workbench-")?;
        for (file, text) in &generated.files {
            let path = include.path().join(file);
            std::fs::write(&path, text).map_err(|e| err!("{}: {e}", path.display()))?;
        }
        Ok(Some(Self {
            queries: generated.query_source.map(|s| include.path().join(s)),
            include,
            digest: generated.digest,
        }))
    }

    /// The generated query source, which is compiled with the module.
    pub(in crate::build) fn queries_source(&self) -> Option<&Path> {
        self.queries.as_deref()
    }

    pub(in crate::build) fn dir(&self) -> &Path {
        self.include.path()
    }

    pub(in crate::build) fn digest(&self) -> &[u8; 32] {
        &self.digest
    }
}

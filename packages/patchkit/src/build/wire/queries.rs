//! The queries of one module: its `workbench/<name>.proto` (one file, one `service`), checked, with the C that patchkit generates from it
//! and the digest that keys the module build on it.

use super::budget;
use super::c_codec::CCodec;
use super::schema::Schema;
use crate::build::module_files::{DirFiles, ModuleFiles};
use crate::error::*;
use sha2::{Digest, Sha256};
use std::path::Path;

/// The generated files' names: the module includes the header, patchkit compiles the source with the module.
pub const HEADER: &str = "workbench_queries.h";
pub const SOURCE: &str = "workbench_queries.c";

pub struct Queries {
    /// The proto's file name and the files its imports resolve in: the proto itself and `dk/options.proto`.
    file: String,
    texts: Vec<(String, String)>,
    name: String,
    schema: Schema,
    header: String,
    source: String,
    digest: [u8; 32],
}

/// Where the options proto is, in the repository (`sdk/proto`); a package in memory carries its text with the patchkit that reads it.
pub const OPTIONS_PROTO: &str = "dk/options.proto";

impl Queries {
    /// The queries of the module in `moddir`; `None` when it has no `workbench/*.proto`. `root` is the repository (`sdk/proto` holds
    /// `dk/options.proto`).
    pub fn read(root: &Path, moddir: &Path) -> Result<Option<Queries>> {
        let files = DirFiles(moddir);
        if proto_names(&files).is_empty() {
            return Ok(None);
        }
        let options_path = root.join("sdk/proto").join(OPTIONS_PROTO);
        let options = std::fs::read_to_string(&options_path)
            .map_err(|e| err!("{}: {e}", options_path.display()))?;
        Self::read_files(&files, &options)
    }

    /// The queries of the module whose files are `files` (a folder, a package in memory); `options` is the text of `dk/options.proto`.
    pub fn read_files(files: &dyn ModuleFiles, options: &str) -> Result<Option<Queries>> {
        let protos = proto_names(files);
        let file = match protos.as_slice() {
            [] => return Ok(None),
            [one] => one.clone(),
            [_, second, ..] => {
                return Err(err!(
                    "{}: a module has one .proto, found {second} as well",
                    files.describe("workbench")
                ));
            }
        };
        let path = files.describe(&format!("workbench/{file}"));
        let source = files
            .read(&format!("workbench/{file}"))
            .ok_or_else(|| err!("{path}: not readable"))?;
        let text = String::from_utf8(source.clone()).map_err(|_| err!("{path}: not UTF-8"))?;
        let name = file.trim_end_matches(".proto").to_string();
        let texts = vec![
            (file.clone(), text),
            (OPTIONS_PROTO.to_string(), options.to_string()),
        ];
        let schema = Schema::read_texts(&texts, &file)?;
        let Some(service) = &schema.service else {
            return Err(err!("{path}: the schema needs one service"));
        };
        if service.methods.is_empty() {
            return Err(err!("{path}: the service has no method"));
        }
        if schema.package.is_empty() {
            return Err(err!(
                "{path}: the schema needs a package (it starts the C names)"
            ));
        }
        budget::check(&schema).map_err(|e| err!("{path}: {e}"))?;
        let prefix = schema.package.replace('.', "_");
        let generated = CCodec::render(&schema, &prefix, HEADER);
        let mut digest = Sha256::new();
        for part in [
            source.as_slice(),
            options.as_bytes(),
            generated.header.as_bytes(),
            generated.source.as_bytes(),
        ] {
            digest.update(part);
            digest.update(b"\0");
        }
        Ok(Some(Queries {
            file,
            texts,
            name,
            schema,
            header: generated.header,
            source: generated.source,
            digest: digest.finalize().into(),
        }))
    }

    /// The proto file's name without the extension: the name of the generated TypeScript.
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn header(&self) -> &str {
        &self.header
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    /// The proto, the options and the generated C: the part of the build key that the queries add.
    pub fn digest(&self) -> &[u8; 32] {
        &self.digest
    }

    /// The descriptor set of the schema and its imports (input of the protobuf-es generator).
    pub fn descriptor_set(&self) -> Result<Vec<u8>> {
        Schema::descriptor_set_texts(&self.texts, &self.file)
    }

    /// The method names in service order: the method number is the position plus one.
    pub fn methods(&self) -> Vec<String> {
        self.schema
            .service
            .iter()
            .flat_map(|s| s.methods.iter().map(|m| m.name.clone()))
            .collect()
    }
}

/// The `.proto` files in the module's `workbench` folder.
fn proto_names(files: &dyn ModuleFiles) -> Vec<String> {
    files
        .names("workbench")
        .into_iter()
        .filter(|n| n.ends_with(".proto"))
        .collect()
}

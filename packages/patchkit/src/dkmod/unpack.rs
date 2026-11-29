//! Reading a `.dkmod`: every check of what comes in.

use super::archive;
use super::package::{PACKAGE, PAGE, PackageManifest};
use crate::error::*;
use std::collections::{BTreeMap, BTreeSet};

/// A `.dkmod` that passed the checks: the manifest, the module's files (without the page) and the page bundle.
#[derive(Clone, Debug)]
pub struct Dkmod {
    manifest: PackageManifest,
    files: BTreeMap<String, Vec<u8>>,
    page: Option<Vec<u8>>,
}

fn unsafe_name(name: &str) -> bool {
    name.is_empty()
        || name.ends_with('/')
        || name.starts_with('/')
        || name.contains('\\')
        || name.contains('\0')
        || name
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
}

impl Dkmod {
    /// Opens a `.dkmod`. Refuses an unsafe entry name, a file that `package.toml` does not list or lists without a file, a sha256 that differs from
    /// the listed one, a package id that is not the module's id, the author `core` and the type `framework`.
    pub fn read(bytes: &[u8]) -> Result<Self> {
        let mut entries = BTreeMap::new();
        for (name, data) in archive::read(bytes)? {
            if unsafe_name(&name) {
                return Err(err!("unsafe entry {name:?}"));
            }
            if entries.insert(name.clone(), data).is_some() {
                return Err(err!("entry {name:?} appears twice"));
            }
        }
        let text = entries
            .remove(PACKAGE)
            .ok_or_else(|| err!("no {PACKAGE}"))?;
        let manifest = PackageManifest::parse(
            std::str::from_utf8(&text).map_err(|_| err!("{PACKAGE} is not UTF-8"))?,
        )?;
        let listed: BTreeSet<&String> = manifest.files.keys().collect();
        let present: BTreeSet<&String> = entries.keys().collect();
        if listed != present {
            let extra: Vec<_> = present.difference(&listed).collect();
            let missing: Vec<_> = listed.difference(&present).collect();
            return Err(err!(
                "files and {PACKAGE} disagree (not listed: {extra:?}; missing: {missing:?})"
            ));
        }
        for (path, want) in &manifest.files {
            let got = sha256_hex(&entries[path]);
            if &got != want {
                return Err(err!("{path}: sha256 {got} is not the listed {want}"));
            }
        }
        match (manifest.page_sha256(), entries.contains_key(PAGE)) {
            (Some(sha), true) if sha == manifest.files[PAGE] => {}
            (None, false) => {}
            _ => return Err(err!("{PAGE} and the [page] entry of {PACKAGE} disagree")),
        }
        let module = entries
            .get("module.toml")
            .ok_or_else(|| err!("no module.toml"))?;
        let module: toml::Table = toml::from_str(
            std::str::from_utf8(module).map_err(|_| err!("module.toml is not UTF-8"))?,
        )?;
        let head = match module.get("module") {
            Some(toml::Value::Table(t)) => t,
            _ => return Err(err!("module.toml has no [module] table")),
        };
        let text = |t: &toml::Table, k: &str| match t.get(k) {
            Some(toml::Value::String(s)) => s.clone(),
            _ => String::new(),
        };
        if text(head, "id") != manifest.id {
            return Err(err!(
                "package id {:?} is not the module's id {:?}",
                manifest.id,
                text(head, "id")
            ));
        }
        let core = manifest.id.split('/').next() == Some("core");
        for (who, author, kind) in [
            (PACKAGE, manifest.author.clone(), manifest.kind.clone()),
            ("module.toml", text(head, "author"), text(head, "type")),
        ] {
            if author == "core" || core {
                return Err(err!(
                    "{who}: the author core is reserved for the repository's own modules"
                ));
            }
            if kind == "framework" {
                return Err(err!(
                    "{who}: the type framework is internal and cannot be imported"
                ));
            }
        }
        let page = entries.remove(PAGE);
        Ok(Self {
            manifest,
            files: entries,
            page,
        })
    }

    pub fn manifest(&self) -> &PackageManifest {
        &self.manifest
    }

    /// The module's files, path to bytes, without the page bundle.
    pub fn files(&self) -> &BTreeMap<String, Vec<u8>> {
        &self.files
    }

    /// The prebuilt page bundle (`page/index.js`).
    pub fn page(&self) -> Option<&[u8]> {
        self.page.as_deref()
    }

    /// `module.toml` as text (the read checked that it is UTF-8).
    pub fn module_toml(&self) -> &str {
        std::str::from_utf8(&self.files["module.toml"]).unwrap_or_default()
    }

    /// The module's files as one buffer: a u32 (little endian) length of the index, the index as JSON `{path: [offset, length]}` (offsets from
    /// the end of the index) and the bytes. The browser build reads it (`pk_dkmod_files`); the page bundle is not in it.
    pub fn files_bundle(&self) -> Vec<u8> {
        let mut index = serde_json::Map::new();
        let mut data = Vec::new();
        for (path, bytes) in &self.files {
            index.insert(path.clone(), serde_json::json!([data.len(), bytes.len()]));
            data.extend_from_slice(bytes);
        }
        let index = serde_json::Value::Object(index).to_string().into_bytes();
        let mut out = (index.len() as u32).to_le_bytes().to_vec();
        out.extend_from_slice(&index);
        out.extend_from_slice(&data);
        out
    }

    /// The files of a buffer `files_bundle` wrote, by path.
    pub fn files_from_bundle(buf: &[u8]) -> Result<BTreeMap<String, Vec<u8>>> {
        let short = || err!("the file bundle is cut short");
        let n = u32::from_le_bytes(buf.get(..4).ok_or_else(short)?.try_into().unwrap()) as usize;
        let index = buf.get(4..4 + n).ok_or_else(short)?;
        let data = &buf[4 + n..];
        let index: BTreeMap<String, (usize, usize)> = serde_json::from_slice(index)?;
        index
            .into_iter()
            .map(|(path, (offset, len))| {
                let bytes = data.get(offset..offset + len).ok_or_else(short)?;
                Ok((path, bytes.to_vec()))
            })
            .collect()
    }

    /// What a library shows of the package: identity, the page's hash, the file list, `module.toml` and the summary of its manifest (`null` when it does not parse).
    pub fn summary_json(&self) -> String {
        let m = &self.manifest;
        serde_json::json!({
            "id": m.id,
            "version": m.version,
            "author": m.author,
            "type": m.kind,
            "page_sha256": m.page_sha256(),
            "files": self.files.iter().map(|(p, d)| serde_json::json!({"path": p, "sha256": m.files[p], "size": d.len()})).collect::<Vec<_>>(),
            "manifest": crate::module_summary::ManifestSummary::of_text(self.module_toml()).ok(),
            "module_toml": self.module_toml(),
        })
        .to_string()
    }
}

#[cfg(test)]
mod tests;

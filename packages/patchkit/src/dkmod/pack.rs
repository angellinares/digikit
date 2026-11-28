//! Packing a module's files into a `.dkmod`.

use super::archive;
use super::package::{PACKAGE, PAGE, PackageManifest};
use crate::error::*;
use std::collections::BTreeMap;

fn module_head(files: &BTreeMap<String, Vec<u8>>) -> Result<toml::Table> {
    let text = files
        .get("module.toml")
        .ok_or_else(|| err!("no module.toml"))?;
    let text = std::str::from_utf8(text).map_err(|_| err!("module.toml is not UTF-8"))?;
    let doc: toml::Table = toml::from_str(text)?;
    match doc.get("module") {
        Some(toml::Value::Table(t)) => Ok(t.clone()),
        _ => Err(err!("module.toml has no [module] table")),
    }
}

/// The `.dkmod` of a module: `files` is its folder without `build/` (path with `/` to bytes, `package.toml` not among them) and `page` the
/// prebuilt page bundle. The same input gives the same bytes: `package.toml` first, then the files in path order.
pub fn pack(files: &BTreeMap<String, Vec<u8>>, page: Option<&[u8]>) -> Result<Vec<u8>> {
    for reserved in [PACKAGE, PAGE] {
        if files.contains_key(reserved) {
            return Err(err!("{reserved} is reserved for the package"));
        }
    }
    let head = module_head(files)?;
    let field = |k: &str, need: bool| match head.get(k) {
        Some(toml::Value::String(s)) => Ok(s.clone()),
        None if !need => Ok(String::new()),
        _ => Err(err!("module.toml: [module] {k} is missing or not a string")),
    };
    let mut hashes: BTreeMap<String, String> = files
        .iter()
        .map(|(p, d)| (p.clone(), sha256_hex(d)))
        .collect();
    if let Some(page) = page {
        hashes.insert(PAGE.into(), sha256_hex(page));
    }
    let manifest = PackageManifest::new(
        &field("id", true)?,
        &field("version", true)?,
        &field("author", false)?,
        &field("type", false)?,
        hashes,
        page.map(sha256_hex),
    )?;
    let mut all: BTreeMap<&str, &[u8]> = files
        .iter()
        .map(|(p, d)| (p.as_str(), d.as_slice()))
        .collect();
    if let Some(page) = page {
        all.insert(PAGE, page);
    }
    let text = manifest.text().into_bytes();
    let mut entries = vec![(PACKAGE.to_string(), text)];
    entries.extend(all.into_iter().map(|(p, d)| (p.to_string(), d.to_vec())));
    archive::write(&entries)
}

#[cfg(test)]
pub(crate) mod tests;

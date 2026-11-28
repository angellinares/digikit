//! A module folder as the files of a `.dkmod`, and a package written back into a folder.

use super::unpack::Dkmod;
use crate::error::*;
use std::collections::BTreeMap;
use std::path::Path;

const JUNK_NAMES: [&str; 3] = [".DS_Store", "Thumbs.db", "desktop.ini"];
const JUNK_DIRS: [&str; 5] = [
    "__pycache__",
    ".git",
    ".venv",
    "node_modules",
    ".pytest_cache",
];

fn junk(rel: &Path) -> bool {
    let parts: Vec<_> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let name = parts.last().map(String::as_str).unwrap_or("");
    parts.first().is_some_and(|p| p == "build")
        || JUNK_NAMES.contains(&name)
        || name.starts_with("._")
        || name.ends_with(".pyc")
        || parts.iter().any(|p| JUNK_DIRS.contains(&p.as_str()))
}

fn walk(dir: &Path, base: &Path, out: &mut BTreeMap<String, Vec<u8>>) -> Result<()> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| err!("{}: {e}", dir.display()))?
        .collect::<std::io::Result<_>>()
        .map_err(|e| err!("{}: {e}", dir.display()))?;
    entries.sort_by_key(|e| e.path());
    for e in entries {
        let path = e.path();
        let rel = path.strip_prefix(base).unwrap();
        let kind = e.file_type().map_err(|e| err!("{}: {e}", path.display()))?;
        if kind.is_symlink() || junk(rel) {
            continue;
        }
        if kind.is_dir() {
            walk(&path, base, out)?;
        } else if kind.is_file() && rel != Path::new(super::PACKAGE) {
            let name = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            out.insert(
                name,
                std::fs::read(&path).map_err(|e| err!("{}: {e}", path.display()))?,
            );
        }
    }
    Ok(())
}

/// The files of a module folder that a package holds: path with `/` to bytes, without `build/`, `package.toml` and junk files.
pub fn module_files(dir: &Path) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut out = BTreeMap::new();
    walk(dir, dir, &mut out)?;
    Ok(out)
}

/// Writes the module's files (not the page bundle) under `dir`.
pub fn write_module(pkg: &Dkmod, dir: &Path) -> Result<()> {
    for (rel, data) in pkg.files() {
        let p = dir.join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| err!("{}: {e}", parent.display()))?;
        }
        std::fs::write(&p, data).map_err(|e| err!("{}: {e}", p.display()))?;
    }
    Ok(())
}

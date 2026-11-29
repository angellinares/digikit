//! `patchkit dkmod export|import|read` (`mise run module:export`, `mise run module:import`, docs/MODULE-AUTHORING.md).

use super::{Dkmod, module_files, pack, write_module};
use crate::error::*;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const USAGE: &str = "usage: patchkit dkmod export ID [-o FILE] [--page FILE]
       patchkit dkmod import FILE [--dir DIR] [--replace]
       patchkit dkmod read FILE";

/// Module roots inside a repository, then the PATCHKIT_MODULES folders that are not inside one of them.
fn roots(root: &Path) -> Vec<PathBuf> {
    let repo: Vec<PathBuf> = ["modules", "runtime", "services", "tests/fixtures/modules"]
        .iter()
        .map(|r| root.join(r))
        .collect();
    let mut out = repo.clone();
    for p in std::env::var_os("PATCHKIT_MODULES")
        .iter()
        .flat_map(std::env::split_paths)
    {
        let inside = std::fs::canonicalize(&p).is_ok_and(|c| {
            repo.iter()
                .filter_map(|r| std::fs::canonicalize(r).ok())
                .any(|r| c.starts_with(r))
        });
        if !p.as_os_str().is_empty() && !inside {
            out.push(p);
        }
    }
    out
}

fn scan(dir: &Path, found: &mut BTreeMap<String, PathBuf>) -> Result<()> {
    let Ok(read) = std::fs::read_dir(dir) else {
        return Ok(());
    };
    let mut entries: Vec<_> = read.flatten().collect();
    entries.sort_by_key(|e| e.path());
    for e in entries {
        let path = e.path();
        let name = e.file_name();
        if path.is_dir() {
            if !["node_modules", "build", ".git", "target"].contains(&&*name.to_string_lossy()) {
                scan(&path, found)?;
            }
        } else if name == "module.toml" {
            let text =
                std::fs::read_to_string(&path).map_err(|e| err!("{}: {e}", path.display()))?;
            let doc: toml::Table =
                toml::from_str(&text).map_err(|e| err!("{}: {e}", path.display()))?;
            if let Some(id) = doc
                .get("module")
                .and_then(|m| m.get("id"))
                .and_then(|i| i.as_str())
                && let Some(other) = found.insert(id.to_string(), dir.to_path_buf())
            {
                return Err(err!(
                    "duplicate module id {id}: {} and {}",
                    other.display(),
                    dir.display()
                ));
            }
        }
    }
    Ok(())
}

/// Module id to folder over all roots.
fn manifests(root: &Path) -> Result<BTreeMap<String, PathBuf>> {
    let mut found = BTreeMap::new();
    for r in roots(root) {
        scan(&r, &mut found)?;
    }
    Ok(found)
}

/// Where the page-bundle target writes the page of a module.
fn page_path(root: &Path, id: &str) -> PathBuf {
    root.join("dist/module-pages").join(id).join("index.js")
}

fn flag(rest: &[String], name: &str) -> Option<String> {
    rest.iter()
        .position(|a| a == name)
        .and_then(|i| rest.get(i + 1))
        .cloned()
}

fn positional(rest: &[String]) -> Result<&String> {
    let mut skip = false;
    for a in rest {
        if skip {
            skip = false;
        } else if ["-o", "--dir", "--page"].contains(&a.as_str()) {
            skip = true;
        } else if !a.starts_with('-') {
            return Ok(a);
        }
    }
    Err(Error(USAGE.into()))
}

fn export(root: &Path, rest: &[String]) -> Result<()> {
    let id = positional(rest)?;
    let dir = manifests(root)?
        .remove(id.as_str())
        .ok_or_else(|| err!("unknown module {id:?}"))?;
    let files = module_files(&dir)?;
    let version = {
        let doc: toml::Table = toml::from_str(&String::from_utf8_lossy(
            files
                .get("module.toml")
                .ok_or_else(|| err!("{}: no module.toml", dir.display()))?,
        ))?;
        doc["module"]["version"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    };
    let page = match flag(rest, "--page") {
        Some(p) => Some(PathBuf::from(p)),
        None if files.contains_key("workbench/index.tsx") => Some(page_path(root, id)),
        None => None,
    };
    let page = page
        .map(|p| {
            std::fs::read(&p).map_err(|e| {
                err!("{id} has a page and {} is unreadable ({e}): run pnpm nx:pilot run {id}:page-bundle", p.display())
            })
        })
        .transpose()?;
    let data = pack(&files, page.as_deref())?;
    let out = flag(rest, "-o").map(PathBuf::from).unwrap_or_else(|| {
        root.join("out/patch")
            .join(format!("{}-{version}.dkmod", id.replace('/', "-")))
    });
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).map_err(|e| err!("{}: {e}", parent.display()))?;
    }
    std::fs::write(&out, data).map_err(|e| err!("{}: {e}", out.display()))?;
    println!("exported {}", out.display());
    Ok(())
}

fn import(root: &Path, rest: &[String]) -> Result<()> {
    let file = positional(rest)?;
    let pkg = Dkmod::read(&std::fs::read(file).map_err(|e| err!("{file}: {e}"))?)
        .map_err(|e| err!("{file}: {e}"))?;
    let id = pkg.manifest().id.clone();
    let dir = match flag(rest, "--dir") {
        Some(d) => PathBuf::from(d),
        None => std::env::var_os("PATCHKIT_MODULES")
            .iter()
            .flat_map(std::env::split_paths)
            .find(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| err!("no target: pass --dir DIR or set PATCHKIT_MODULES to a folder (the repository's modules/ is never written by default)"))?,
    };
    let target = dir.join(id.split_once('/').map_or(id.as_str(), |(_, n)| n));
    match manifests(root)?.get(&id) {
        Some(known) if !rest.iter().any(|a| a == "--replace") => {
            return Err(err!(
                "{id} is already known ({}); use --replace to overwrite it",
                known.display()
            ));
        }
        Some(known) => {
            let same =
                |a: &Path, b: &Path| std::fs::canonicalize(a).ok() == std::fs::canonicalize(b).ok();
            if !same(known, &target) {
                return Err(err!(
                    "{id} lives in {}, not in {}: pass --dir {} to replace it",
                    known.display(),
                    target.display(),
                    known.parent().unwrap_or(known).display()
                ));
            }
            std::fs::remove_dir_all(&target).map_err(|e| err!("{}: {e}", target.display()))?;
        }
        None if target.exists() => {
            return Err(err!("{} exists and is not module {id}", target.display()));
        }
        None => {}
    }
    write_module(&pkg, &target)?;
    println!("imported {}", target.display());
    Ok(())
}

pub fn run(root: &Path, rest: &[String]) -> Result<()> {
    match rest.split_first() {
        Some((cmd, args)) if cmd == "export" => export(root, args),
        Some((cmd, args)) if cmd == "import" => import(root, args),
        Some((cmd, args)) if cmd == "read" => {
            let file = positional(args)?;
            let pkg = Dkmod::read(&std::fs::read(file).map_err(|e| err!("{file}: {e}"))?)
                .map_err(|e| err!("{file}: {e}"))?;
            println!("{}", pkg.summary_json());
            Ok(())
        }
        _ => Err(Error(USAGE.into())),
    }
}

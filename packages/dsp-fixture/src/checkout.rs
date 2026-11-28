//! Checkout paths and module IDs the fixtures and the report folders share.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const RUNS: &str = "out/runs";
/// The largest report the workbench reads or a fixture publishes.
pub const REPORT_LIMIT: u64 = 4 * 1024 * 1024;

pub fn valid_module_id(module: &str) -> bool {
    let valid_part = |part: &str| {
        !part.is_empty()
            && !part.starts_with('-')
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    };
    module
        .split_once('/')
        .is_some_and(|(author, name)| valid_part(author) && valid_part(name))
}

pub fn require_directory(dir: &Path) -> io::Result<()> {
    if !fs::symlink_metadata(dir)?.is_dir() || fs::canonicalize(dir)? != dir {
        return Err(io::Error::other(format!(
            "{} must be a regular directory inside the checkout.",
            dir.display()
        )));
    }
    Ok(())
}

pub fn runs_directory(root: &Path, create: bool) -> io::Result<PathBuf> {
    for relative in ["out", RUNS] {
        let dir = root.join(relative);
        if create {
            match fs::create_dir(&dir) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e),
            }
        }
        require_directory(&dir)?;
    }
    Ok(root.join(RUNS))
}

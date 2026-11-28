//! The patched-image snapshot store (`<run_dir>/patched`, or `DIGI_SNAPSHOT_DIR`): one entry per patched image, named by its
//! content key. Entries are never rewritten, so the store only grows; this owner bounds it with a least-recently-used cap,
//! the same policy as the card cache of `tools/patchkit/pk_digikit_scen.py` (`card_used`).
//!
//! An entry is used when a load restores it (`used`: its mtime orders the eviction). After a new entry is published,
//! `evict_except` deletes least recently used entries until the store is under the cap; the new one is never deleted.
//! The cap is `DIGI_SNAPSHOT_MAX_GB` (default 5; `0` means no cap).

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Default cap of the store in GB.
const DEFAULT_MAX_GB: u64 = 5;

/// A snapshot store directory with its size cap.
pub struct SnapshotStore {
    root: PathBuf,
    cap_bytes: Option<u64>,
}

impl SnapshotStore {
    /// The store at `root`, capped by `DIGI_SNAPSHOT_MAX_GB`.
    pub fn from_env(root: &Path) -> Self {
        let gb = std::env::var("DIGI_SNAPSHOT_MAX_GB")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(DEFAULT_MAX_GB);
        Self::new(root, (gb > 0).then(|| gb.saturating_mul(1 << 30)))
    }

    pub fn new(root: &Path, cap_bytes: Option<u64>) -> Self {
        Self {
            root: root.to_path_buf(),
            cap_bytes,
        }
    }

    /// Mark an entry (a directory or file under the root) as used now.
    pub fn used(entry: &Path) {
        if let Ok(file) = fs::File::open(entry) {
            let _ = file.set_modified(SystemTime::now());
        }
    }

    /// Delete least recently used entries while the store holds more than the cap. `keep` (a new or just used entry) stays.
    /// Dot-prefixed names (staging dirs of a boot in flight) are neither counted nor deleted.
    pub fn evict_except(&self, keep: &Path) {
        let Some(cap) = self.cap_bytes else {
            return;
        };
        let Ok(dir) = fs::read_dir(&self.root) else {
            return;
        };
        let mut entries = Vec::new();
        for item in dir.flatten() {
            if item.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            // An entry another process deleted meanwhile is skipped.
            let Ok(mtime) = item.metadata().and_then(|m| m.modified()) else {
                continue;
            };
            entries.push((mtime, allocated_bytes(&item.path()), item.path()));
        }
        let mut total: u64 = entries.iter().map(|e| e.1).sum();
        entries.sort();
        for (_, size, path) in entries {
            if total <= cap {
                break;
            }
            if path == keep {
                continue;
            }
            remove_entry(&path);
            total = total.saturating_sub(size);
        }
    }
}

/// Rename aside, then remove: a reader of the entry never sees a half-deleted one.
fn remove_entry(path: &Path) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let name = path
        .file_name()
        .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let aside = path.with_file_name(format!(".evict-{name}-{}-{nanos:x}", std::process::id()));
    let target = if fs::rename(path, &aside).is_ok() {
        aside
    } else {
        path.to_path_buf()
    };
    let _ = fs::remove_dir_all(&target).or_else(|_| fs::remove_file(&target));
}

/// Bytes on disk of a file or a directory tree (sparse files count their allocated blocks).
fn allocated_bytes(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.is_dir() {
        return fs::read_dir(path)
            .map(|d| d.flatten().map(|e| allocated_bytes(&e.path())).sum())
            .unwrap_or(0);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.blocks() * 512
    }
    #[cfg(not(unix))]
    {
        meta.len()
    }
}

#[cfg(test)]
mod tests;

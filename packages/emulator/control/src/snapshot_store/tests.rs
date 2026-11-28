use super::*;
use std::time::Duration;

fn entry(root: &Path, name: &str, age_s: u64) -> PathBuf {
    let dir = root.join(name);
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("digi-audio-m5.snap"), vec![1u8; 64 * 1024]).unwrap();
    let file = fs::File::open(&dir).unwrap();
    file.set_modified(SystemTime::now() - Duration::from_secs(age_s))
        .unwrap();
    dir
}

#[test]
fn over_cap_evicts_the_oldest_and_keeps_the_new_and_the_just_used() {
    let root = std::env::temp_dir().join(format!("digi-snapshot-store-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    let oldest = entry(&root, "a", 400);
    let used = entry(&root, "b", 300);
    let middle = entry(&root, "c", 200);
    let new = entry(&root, "d", 0);
    SnapshotStore::used(&used);
    let each = allocated_bytes(&new);
    // The cap holds two entries: the two least recently used go.
    SnapshotStore::new(&root, Some(each * 2)).evict_except(&new);
    assert!(!oldest.exists() && !middle.exists());
    assert!(used.exists() && new.exists());
    let _ = fs::remove_dir_all(&root);
}

//! The fixture card: staged folder, content-keyed image cache and the private copy a phase boots from.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use digi_control::cards;
use patchkit::fixture_card::stage_fixture_folder;

use crate::slot::cancelled;
use crate::spec::{FixtureKind, FixturePhase, Spec};

const DEBUG: &str = "digikit/debug";
const REMOTE: &str = "digikit/remote";
const TRACK_SELECT: &str = "test/track-select";
const CACHE: &str = ".dsp-fixture-cache";

pub(crate) fn cache_root(spec: &Spec) -> PathBuf {
    spec.root.join("out/runs").join(CACHE).join(&spec.device)
}

/// Stage the card folder, build its image into the shared cache (content-keyed) and copy it, with its key, into the private
/// `dir`. The baseline card holds the selected module unselected, so the selection is part of the key (the card key leaves it out).
pub(crate) fn build_card(
    spec: &Spec,
    dir: &Path,
    phase: FixturePhase,
    cancel: &AtomicBool,
) -> Result<PathBuf, String> {
    let mut modules = vec![
        (spec.module.as_str(), phase == FixturePhase::Selected),
        (DEBUG, true),
    ];
    let carrier = spec
        .project_carrier
        .as_deref()
        .filter(|_| phase == FixturePhase::Selected);
    if spec.kind == FixtureKind::Fx || carrier.is_some() {
        modules.push((REMOTE, true));
    }
    if let Some(carrier) = carrier {
        modules.push((carrier, true));
    }
    if spec.module != spec.probe {
        modules.push((spec.probe.as_str(), true));
    }
    if spec.sample_pool {
        modules.push((TRACK_SELECT, true));
    }
    let staging = dir.join("plus_drive");
    stage_fixture_folder(&spec.root, &spec.device, &spec.version, &modules, &staging)
        .map_err(|e| e.to_string())?;
    cancelled(cancel)?;
    let stock = read_stock(&spec.stock, &spec.stock_sha)?;
    let files = cards::list_files(&staging)?;
    let selection = fs::read_to_string(staging.join("digikit/selection.txt")).unwrap_or_default();
    let key = cards::sha256_hex(
        format!(
            "dsp-fixture-card-v1\0{}\0{selection}",
            cards::card_key(&spec.device, &stock, &staging, &files)?
        )
        .as_bytes(),
    );
    let cards_dir = cache_root(spec).join("cards");
    let cached = cards_dir.join(format!("{key}.img"));
    publish_cached(&cached, |image| {
        cards::build_card(&spec.device, &stock, &staging, image, |_, _| {}).map(drop)
    })?;
    cancelled(cancel)?;
    let card = dir.join("fixture.img");
    fs::copy(&cached, &card).map_err(|e| format!("{}: {e}", card.display()))?;
    fs::write(dir.join("card.key"), &key).map_err(|e| e.to_string())?;
    let _ = fs::remove_dir_all(&staging);
    Ok(card)
}

/// Make `cached` exist as a complete image. The builder writes into a private directory beside it (the image writer's own
/// temporary name is fixed, so concurrent builds must not share a directory) and the result is hard-linked into place, which
/// is atomic and never replaces an image another run published first: an existing `cached` is a hit.
fn publish_cached(
    cached: &Path,
    build: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    if cached.is_file() {
        return Ok(());
    }
    let dir = cached
        .parent()
        .ok_or("The card cache path has no folder.")?;
    fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let private = tempfile::Builder::new()
        .prefix(".build-")
        .tempdir_in(dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    let image = private.path().join("card.img");
    build(&image)?;
    match fs::hard_link(&image, cached) {
        Ok(()) => Ok(()),
        Err(_) if cached.is_file() => Ok(()),
        Err(e) => Err(format!("{}: {e}", cached.display())),
    }
}

pub(crate) fn read_stock(path: &Path, expected: &str) -> Result<Vec<u8>, String> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if cards::sha256_hex(&bytes) != expected {
        return Err(format!(
            "{} differs from the acceptance stock firmware.",
            path.display()
        ));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::publish_cached;
    use std::fs;
    use std::sync::{Arc, Barrier};

    fn image(tag: u8) -> Vec<u8> {
        vec![tag; 1 << 20]
    }

    #[test]
    fn racing_builds_publish_one_complete_image() {
        let root = tempfile::tempdir().unwrap();
        let cached = Arc::new(root.path().join("cards/key.img"));
        let barrier = Arc::new(Barrier::new(2));
        let workers: Vec<_> = (1..=2u8)
            .map(|tag| {
                let (cached, barrier) = (Arc::clone(&cached), Arc::clone(&barrier));
                std::thread::spawn(move || {
                    barrier.wait();
                    publish_cached(&cached, |path| {
                        // Written in pieces so the two builds overlap.
                        let bytes = image(tag);
                        for chunk in bytes.chunks(1 << 16) {
                            use std::io::Write;
                            fs::OpenOptions::new()
                                .create(true)
                                .append(true)
                                .open(path)
                                .and_then(|mut f| f.write_all(chunk))
                                .map_err(|e| e.to_string())?;
                            std::thread::yield_now();
                        }
                        Ok(())
                    })
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap().unwrap();
        }
        let bytes = fs::read(&*cached).unwrap();
        assert!(
            bytes == image(1) || bytes == image(2),
            "a complete image from one build"
        );
        let names: Vec<_> = fs::read_dir(cached.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(
            names.len(),
            1,
            "private build directories are removed: {names:?}"
        );
    }

    #[test]
    fn existing_image_is_a_hit() {
        let root = tempfile::tempdir().unwrap();
        let cached = root.path().join("key.img");
        fs::write(&cached, b"done").unwrap();
        publish_cached(&cached, |_| Err("must not build".into())).unwrap();
        assert_eq!(fs::read(&cached).unwrap(), b"done");
    }
}

//! The card folder of a target fixture: the packed modules, the card's selection, the services they need with the port file, and
//! the system package, laid out as `pk_dkrt.build_card` and the dev loop's card (`packages/test-support/src/dev/card.ts`) lay out a store.
//! The folder is a +Drive folder: the card builder turns it into an image, and `digikit/selection.txt` becomes the selection record.

use crate::error::*;
use crate::module::{LibrarySource, Module, selected_library};
use crate::pack::{PackOptions, pack_module};
use crate::port::Registry;
use serde::Deserialize;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

/// The store path of the system package: stage 1 reads `digikit/system.dksp` of the store, and the store is the card's `digikit/`
/// folder, so the file is `digikit/digikit/system.dksp` of the +Drive folder (`SYSTEM_PACKAGE_STORE_PATH` of `pk_harness.py`).
const SYSTEM_PACKAGE: &str = "digikit/system.dksp";

/// Lay out the card folder `folder` (which must not hold the staged files yet) for `device` on firmware `version`.
/// `modules` are `(module id, in the card's saved selection)`; every id is packed to `digikit/modules/<name>.dkm`.
pub fn stage_fixture_folder(
    root: &Path,
    device: &str,
    version: &str,
    modules: &[(&str, bool)],
    folder: &Path,
) -> Result<()> {
    let ids: Vec<String> = modules.iter().map(|(id, _)| id.to_string()).collect();
    let library = selected_library(root, &LibrarySource::default(), false, &ids, &ids)?;
    let options = PackOptions {
        device: Some(device.to_string()),
        ..Default::default()
    };
    let store = folder.join("digikit");
    let mut selection = String::new();
    let mut packs = Vec::new();
    for (id, selected) in modules {
        let (_, name) = id
            .split_once('/')
            .ok_or_else(|| err!("{id} is not a module id (author/name)"))?;
        let rel = format!("modules/{name}.dkm");
        let packed = pack_module(&library, id, &options)?;
        write_new(&store.join(&rel), &packed.bytes)?;
        if *selected {
            selection.push_str(&rel);
            selection.push('\n');
        }
        packs.push(packed.bytes);
    }
    let files: Vec<&[u8]> = packs.iter().map(Vec::as_slice).collect();
    let staged = crate::services::stage_required(root, device, &files, &store.join("services"))?;
    if staged > 0 {
        let (name, bytes) = port_file(root, device, version)?;
        write_new(&store.join("ports").join(name), &bytes)?;
    }
    let package = crate::syspkg::build_from_repo(root)?;
    write_new(&store.join(SYSTEM_PACKAGE), package.bytes())?;
    if !selection.is_empty() {
        write_new(&store.join("selection.txt"), selection.as_bytes())?;
    }
    Ok(())
}

/// The port file of `device` on firmware `version`, built from committed data (`patchkit port build`): its name and bytes.
fn port_file(root: &Path, device: &str, version: &str) -> Result<(String, Vec<u8>)> {
    let registry = Registry::from_dir(&root.join("ports"))?;
    let port = registry
        .ports
        .iter()
        .find(|p| p.port.device == device && p.port.version == version)
        .ok_or_else(|| err!("no port for {device} {version}"))?;
    let texts = crate::fwgen::fw_texts(root)?;
    let decls: Vec<&str> = texts.iter().map(String::as_str).collect();
    let data = crate::portfile::build_data(&registry, port, &decls, false)?;
    Ok((
        crate::portfile::file_name(port),
        crate::portfile::pack(&data)?,
    ))
}

/// Whether the module's conformance fixtures include the sample pool (the fixture then stages `test/track-select` too).
pub fn uses_sample_pool(module: &Module) -> Result<bool> {
    #[derive(Deserialize)]
    struct Manifest {
        conformance: Option<Conformance>,
    }
    #[derive(Deserialize)]
    struct Conformance {
        #[serde(default)]
        fixtures: Vec<String>,
    }
    let path = module.dir.join("module.toml");
    let text = fs::read_to_string(&path).map_err(|e| err!("{}: {e}", path.display()))?;
    let manifest: Manifest = toml::from_str(&text).map_err(|e| err!("{}: {e}", path.display()))?;
    Ok(manifest
        .conformance
        .is_some_and(|c| c.fixtures.iter().any(|f| f == "sample-pool")))
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().expect("fixture file parent");
    fs::create_dir_all(dir)
        .and_then(|()| File::create_new(path)?.write_all(bytes))
        .map_err(|e| err!("{}: {e}", path.display()))
}

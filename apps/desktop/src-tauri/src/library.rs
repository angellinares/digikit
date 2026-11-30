//! The module library: the `.dkm` files of the run-time modules, one folder per device (`out/modules/<device>/<id>.dkm`).
//! The modules are listed from their manifests (`lib_manifests`) and compiled when installed (`lib_package` gives a module folder as the bytes of a
//! `.dkmod`); this folder holds what is not compiled on install: the built services and port files that `lib_services` copies in. `lib_scan` and
//! `lib_read` let the page read the folder (the one thing the page cannot do itself: file access). A packaged app would bundle a
//! folder and point LIBRARY_DIR there.
use std::path::{Path, PathBuf};

use serde::Serialize;

/// The library folder, relative to the repository root (one subfolder per device short name).
const LIBRARY_DIR: &str = "out/modules";

#[derive(Serialize, Debug, PartialEq)]
pub struct LibFile {
    /// Relative to the device's folder, `/` separated (`<author/name>.dkm`).
    pub path: String,
    pub size: u64,
}

fn device_dir(root: &Path, device: &str) -> Result<PathBuf, String> {
    if device.is_empty()
        || !device
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return Err(format!("not a device id: {device:?}"));
    }
    Ok(root.join(LIBRARY_DIR).join(device))
}

fn walk(dir: &Path, base: &Path, out: &mut Vec<LibFile>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let meta = entry.metadata()?;
        if meta.is_dir() {
            walk(&path, base, out)?;
        } else if path
            .extension()
            .is_some_and(|e| e == "dkm" || e == "dks" || e == "dkport")
        {
            let rel = path.strip_prefix(base).unwrap_or(&path);
            let rel = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            out.push(LibFile {
                path: rel,
                size: meta.len(),
            });
        }
    }
    Ok(())
}

/// The `.dkm` module files, the `.dks` service files and the `.dkport` port files under the device's folder, by path. A missing folder is an empty library.
pub fn scan(root: &Path, device: &str) -> Result<Vec<LibFile>, String> {
    let dir = device_dir(root, device)?;
    let mut out = vec![];
    match walk(&dir, &dir, &mut out) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// The bytes of one library file; a path that leaves the device's folder is refused.
pub fn read(root: &Path, device: &str, rel: &str) -> Result<Vec<u8>, String> {
    let dir = device_dir(root, device)?;
    if rel
        .split('/')
        .any(|p| p.is_empty() || p == "." || p == "..")
        || !(rel.ends_with(".dkm") || rel.ends_with(".dks") || rel.ends_with(".dkport"))
    {
        return Err(format!("not a library file: {rel:?}"));
    }
    let path = dir.join(rel);
    std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))
}

const MAP_EXT: &str = ".addrmap.json";

/// Keep the address map of a module the app compiled, as `<device folder>/<author/name>.addrmap.json` (the map names the build it is of: its key holds the
/// `.dkm`'s sha256, so a rebuild's map replaces the old one). The id is `author/name`; a path that leaves the folder is refused.
pub fn store_map(root: &Path, device: &str, id: &str, json: &str) -> Result<(), String> {
    let dir = device_dir(root, device)?;
    if id.split('/').count() != 2
        || id
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == ".." || p.contains(['\\', ':']))
    {
        return Err(format!("not a module id: {id:?}"));
    }
    let path = dir.join(format!("{id}{MAP_EXT}"));
    if std::fs::read(&path).ok().as_deref() == Some(json.as_bytes()) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    std::fs::write(&path, json).map_err(|e| format!("{}: {e}", path.display()))
}

fn walk_maps(dir: &Path, base: &Path, out: &mut Vec<LibMap>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            walk_maps(&path, base, out)?;
        } else if let Some(id) = path
            .strip_prefix(base)
            .ok()
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .and_then(|r| r.strip_suffix(MAP_EXT).map(str::to_string))
        {
            out.push(LibMap {
                id,
                json: std::fs::read_to_string(&path)?,
            });
        }
    }
    Ok(())
}

/// One compiled module's address map, a file of the device's folder (`<author/name>.addrmap.json`, written by `store_map`).
#[derive(Serialize, Debug, PartialEq)]
pub struct LibMap {
    /// The module's library path without `.dkm` (`author/name`).
    pub id: String,
    /// The map file's JSON text.
    pub json: String,
}

/// Where the ship maps of prepared firmware images are kept, one folder per device: `out/addrmap/<device>/<image id>.ship.json`.
const SHIP_DIR: &str = "out/addrmap";

/// The ship map of a firmware image and the addresses of its load-table symbols (`firmware_prepare` writes it; docs/ADDRMAP.md "Workbench").
#[derive(Serialize, serde::Deserialize, Debug, PartialEq, Clone)]
pub struct ShipRecord {
    /// The id the image reports in INFO after the flash, 16 hex digits.
    pub image_id: String,
    /// The ship map as JSON text.
    pub ship: String,
    /// Symbol name to byte address.
    pub symbols: std::collections::BTreeMap<String, u64>,
}

fn ship_file(root: &Path, device: &str, image_id: &str) -> Result<PathBuf, String> {
    if image_id.is_empty() || !image_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("not an image id: {image_id:?}"));
    }
    if device.is_empty()
        || !device
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return Err(format!("not a device id: {device:?}"));
    }
    Ok(root
        .join(SHIP_DIR)
        .join(device)
        .join(format!("{image_id}.ship.json")))
}

/// Keep the ship map of a prepared image for the workbench (written when its bytes changed).
pub fn store_ship(root: &Path, device: &str, record: &ShipRecord) -> Result<(), String> {
    let path = ship_file(root, device, &record.image_id)?;
    let text = serde_json::to_string(record).map_err(|e| e.to_string())?;
    if std::fs::read(&path).ok().as_deref() == Some(text.as_bytes()) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    std::fs::write(&path, text).map_err(|e| format!("{}: {e}", path.display()))
}

/// What `lib_maps` answers: the ship maps kept for the device's images and the address maps of its built modules.
#[derive(Serialize, Debug, PartialEq)]
pub struct LibMaps {
    pub ships: Vec<ShipRecord>,
    pub modules: Vec<LibMap>,
}

/// The kept ship maps of a device, by image id; a file that does not parse is left out.
fn read_ships(root: &Path, device: &str) -> Result<Vec<ShipRecord>, String> {
    let dir = ship_file(root, device, "0")?
        .parent()
        .map(Path::to_path_buf)
        .ok_or("no folder")?;
    let mut out: Vec<ShipRecord> = vec![];
    match std::fs::read_dir(&dir) {
        Ok(entries) => {
            for e in entries.flatten() {
                if e.path().to_string_lossy().ends_with(".ship.json")
                    && let Ok(text) = std::fs::read_to_string(e.path())
                    && let Ok(r) = serde_json::from_str::<ShipRecord>(&text)
                {
                    out.push(r);
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    }
    out.sort_by(|a, b| a.image_id.cmp(&b.image_id));
    Ok(out)
}

/// The address maps of the device: the ship maps of its prepared images, and the maps of the modules compiled for it (`store_map`); a missing folder is an empty list.
pub fn read_maps(root: &Path, device: &str) -> Result<LibMaps, String> {
    let dir = device_dir(root, device)?;
    let mut modules = vec![];
    match walk_maps(&dir, &dir, &mut modules) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    }
    modules.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(LibMaps {
        ships: read_ships(root, device)?,
        modules,
    })
}

/// The manifests of the repository's run-time modules under patchkit's `REPO_MODULE_ROOTS` (the library's roots, `PATCHKIT_MODULES` too): id, version, type, ports and
/// needs, from the manifests alone (patchkit's own parser; no object is read, nothing is built or packed), sorted by id.
pub fn manifests(root: &Path) -> Result<Vec<patchkit::module_summary::ManifestSummary>, String> {
    let source = patchkit::module::LibrarySource::default();
    let headers = patchkit::module::library_with(root, &source, false, Some(&[][..]))
        .map_err(|e| e.to_string())?;
    let mut out: Vec<_> = headers
        .modules
        .iter()
        .filter(|m| m.manifest.module.is_runtime())
        .map(|m| {
            patchkit::module_summary::ManifestSummary::of_parts(
                &m.manifest.module,
                &m.manifest.service_imports,
            )
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out.dedup_by(|a, b| a.id == b.id);
    Ok(out)
}

/// The repository module `id` as the bytes of a `.dkmod` (its folder without `build/`, packed in memory), so a repository module is compiled the way an
/// imported package is.
pub fn package(root: &Path, id: &str) -> Result<Vec<u8>, String> {
    let source = patchkit::module::LibrarySource::default();
    let headers = patchkit::module::library_with(root, &source, false, Some(&[][..]))
        .map_err(|e| e.to_string())?;
    let module = headers
        .modules
        .iter()
        .find(|m| m.manifest.module.id == id)
        .ok_or_else(|| format!("no module {id} in the repository"))?;
    let files = patchkit::dkmod::module_files(&module.dir).map_err(|e| e.to_string())?;
    patchkit::dkmod::pack(&files, None).map_err(|e| e.to_string())
}

/// The manifests of the repository's run-time modules (`manifests`).
#[tauri::command]
pub async fn lib_manifests() -> Result<Vec<patchkit::module_summary::ManifestSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || manifests(&root()?))
        .await
        .map_err(|e| e.to_string())?
}

/// A repository module as a `.dkmod` (`package`).
#[tauri::command]
pub async fn lib_package(id: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || package(&root()?, &id))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}

fn root() -> Result<PathBuf, String> {
    digi_control::runtime_patch::find_root(None)
}

/// A file that could not be copied into the library folder.
#[derive(Serialize, Debug)]
pub struct LibFailure {
    pub id: String,
    pub error: String,
}

/// Where the built `.dks` services of a device are, relative to the repository root: `dist/modules/<device>/<stem>.dks`.
const SERVICES_DIST_DIR: &str = "dist/modules";
/// Where the port files are (`patchkit:ports`): `dist/ports/<device>-<version>.dkport`.
const PORTS_DIST_DIR: &str = "dist/ports";

/// The message while the Workbench assets are being built (`out/native/run/wb-assets.pending` exists), else none.
fn assets_pending(root: &Path) -> Option<String> {
    root.join("out/native/run/wb-assets.pending")
        .exists()
        .then(|| "Workbench assets are still building (see out/native/run/wb-assets.log); try again when it finishes. If no build is running, delete out/native/run/wb-assets.pending.".to_string())
}

/// Copy the `.dks` files of `dist/modules/<device>/` and the `.dkport` files of `dist/ports/` for the device (`<device>-<version>.dkport`) into the device's library
/// folder when their bytes changed (as for a `.dkm`). A missing source folder is none. A failure goes to `failures`.
fn copy_services(root: &Path, device: &str, dir: &Path, failures: &mut Vec<LibFailure>) {
    if let Some(error) = assets_pending(root) {
        failures.push(LibFailure {
            id: "services".to_string(),
            error,
        });
        return;
    }
    copy_files(
        &root.join(SERVICES_DIST_DIR).join(device),
        "dks",
        None,
        dir,
        failures,
    );
    copy_files(
        &root.join(PORTS_DIST_DIR),
        "dkport",
        Some(device),
        dir,
        failures,
    );
}

/// The files of `source` with the extension `ext` (and, with `prefix`, a name that starts with `<prefix>-`) copied into `dir` when their bytes changed.
fn copy_files(
    source: &Path,
    ext: &str,
    prefix: Option<&str>,
    dir: &Path,
    failures: &mut Vec<LibFailure>,
) {
    let entries = match std::fs::read_dir(&source) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            failures.push(LibFailure {
                id: "services".to_string(),
                error: format!("{} missing: run `mise run wb:assets`", source.display()),
            });
            return;
        }
        Err(e) => {
            failures.push(LibFailure {
                id: "services".to_string(),
                error: format!("{}: {e}", source.display()),
            });
            return;
        }
    };
    for entry in entries.flatten() {
        let from = entry.path();
        if !from.is_file() || from.extension().is_none_or(|e| e != ext) {
            continue;
        }
        let Some(name) = from.file_name() else {
            continue;
        };
        if prefix.is_some_and(|p| !name.to_string_lossy().starts_with(&format!("{p}-"))) {
            continue;
        }
        let to = dir.join(name);
        let result = std::fs::read(&from).and_then(|bytes| {
            if std::fs::read(&to).ok().as_deref() == Some(bytes.as_slice()) {
                return Ok(());
            }
            std::fs::create_dir_all(dir)?;
            std::fs::write(&to, &bytes)
        });
        if let Err(e) = result {
            failures.push(LibFailure {
                id: name.to_string_lossy().into_owned(),
                error: format!("{}: {e}", from.display()),
            });
        }
    }
}

/// Copy the built services (`.dks`) and the port files of a device into its library folder: the one part of the library that is not compiled on install.
/// Returns what could not be copied.
#[tauri::command]
pub async fn lib_services(device: String) -> Result<Vec<LibFailure>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = root()?;
        let dir = device_dir(&root, &device)?;
        let mut failures = vec![];
        copy_services(&root, &device, &dir, &mut failures);
        Ok(failures)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The built modules of a device (its short name): path and size of each.
#[tauri::command]
pub async fn lib_scan(device: String) -> Result<Vec<LibFile>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(&root()?, &device))
        .await
        .map_err(|e| e.to_string())?
}

/// The address maps of a device: its prepared images' ship maps (`firmware_prepare`) and its built modules' maps (the files beside the `.dkm` files of the folder).
#[tauri::command]
pub async fn lib_maps(device: String) -> Result<LibMaps, String> {
    tauri::async_runtime::spawn_blocking(move || read_maps(&root()?, &device))
        .await
        .map_err(|e| e.to_string())?
}

/// Keep the address map of a module the app compiled (`store_map`).
#[tauri::command]
pub async fn lib_store_map(device: String, id: String, json: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || store_map(&root()?, &device, &id, &json))
        .await
        .map_err(|e| e.to_string())?
}

/// One library file as raw bytes.
#[tauri::command]
pub async fn lib_read(device: String, path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read(&root()?, &device, &path).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The converter of the Samples tab (`apps/web/public/dksample.wasm`, built by `mise run wasm:patchkit`),
/// as raw bytes. The page cannot import it: the file is a build product, not in the repository.
#[tauri::command]
pub async fn sample_wasm() -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = root()?.join("apps/web/public/dksample.wasm");
        std::fs::read(&path)
            .map(tauri::ipc::Response::new)
            .map_err(|e| format!("{}: {e} (build it: mise run wasm:patchkit)", path.display()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The needs reader of the Transfer page: `apps/web/public/patchkit.wasm` (`pk_needs`, the Rust code that infers what a `.dkm` takes of the device;
/// built by `mise run wasm:patchkit`), as raw bytes.
#[tauri::command]
pub async fn patchkit_wasm() -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = root()?;
        if let Some(message) = assets_pending(&root) {
            return Err(message);
        }
        let path = root.join("apps/web/public/patchkit.wasm");
        std::fs::read(&path)
            .map(tauri::ipc::Response::new)
            .map_err(|e| format!("{}: {e} (build it: mise run wb:assets)", path.display()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The profile and address-lookup code of the Log pane: `apps/web/public/dkprof.wasm` (built by `mise run wasm:dkprof`), as raw bytes.
#[tauri::command]
pub async fn dkprof_wasm() -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = root()?;
        if let Some(message) = assets_pending(&root) {
            return Err(message);
        }
        let path = root.join("apps/web/public/dkprof.wasm");
        std::fs::read(&path)
            .map(tauri::ipc::Response::new)
            .map_err(|e| format!("{}: {e} (build it: mise run wasm:dkprof)", path.display()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The short names of the first two devices of the registry (a device with a library, and one without).
    fn two_devices() -> (String, String) {
        let registry = device_profile::Registry::load().unwrap();
        let mut shorts = registry.devices().iter().map(|d| d.short.clone());
        (shorts.next().unwrap(), shorts.next().unwrap())
    }

    fn library(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("digi-library-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join(LIBRARY_DIR).join(two_devices().0);
        std::fs::create_dir_all(dir.join("acme")).unwrap();
        std::fs::create_dir_all(dir.join("test")).unwrap();
        std::fs::write(dir.join("acme/synth.dkm"), b"SYNTH").unwrap();
        std::fs::write(dir.join("test/sine.dkm"), b"SINE!!").unwrap();
        std::fs::write(dir.join("notes.txt"), b"not a module").unwrap();
        root
    }

    #[test]
    fn assets_are_pending_only_while_the_marker_exists() {
        let root = std::env::temp_dir().join(format!("digi-assets-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(assets_pending(&root), None);
        let run = root.join("out/native/run");
        std::fs::create_dir_all(&run).unwrap();
        assert_eq!(assets_pending(&root), None);
        std::fs::write(run.join("wb-assets.pending"), b"").unwrap();
        assert!(assets_pending(&root).unwrap().contains("still building"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_manifests_of_the_repository_list_run_time_modules_without_building() {
        let root = library("manifests");
        let module = |dir: &str, id: &str, extra: &str| {
            let m = root.join(dir);
            std::fs::create_dir_all(&m).unwrap();
            std::fs::write(
                m.join("module.toml"),
                format!("[module]\nid = \"{id}\"\nversion = \"0.3.0\"\nname = \"N\"\ncategory = \"c\"\ntype = \"raw\"\nauthor = \"a\"\nstatus = \"s\"\nsummary = \"s\"\nports = [\"dn2-1.12\"]\n{extra}"),
            )
            .unwrap();
            m
        };
        let synth = module("modules/machine/acme/synth", "acme/synth", "");
        std::fs::create_dir_all(synth.join("src")).unwrap();
        std::fs::write(synth.join("src/a.c"), "int a;").unwrap();
        std::fs::create_dir_all(synth.join("build")).unwrap();
        std::fs::write(synth.join("build/gen.h"), "no").unwrap();
        // a test fixture is listed too
        module("tests/fixtures/modules/c-demo", "test/c-demo", "");
        std::fs::create_dir_all(root.join("modules/fx/acme/bad")).unwrap();
        std::fs::write(root.join("modules/fx/acme/bad/module.toml"), "not toml [").unwrap();
        // a manifest that does not parse fails the read as it did the library's build
        assert!(manifests(&root).is_err());
        std::fs::remove_dir_all(root.join("modules/fx")).unwrap();
        let listed = manifests(&root);
        let listed = listed.unwrap();
        let ids: Vec<&str> = listed.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["acme/synth", "test/c-demo"]);
        assert_eq!(listed[0].version, "0.3.0");
        // the folder as a package: its files without `build/`
        let pkg = package(&root, "acme/synth").unwrap();
        let read = patchkit::dkmod::Dkmod::read(&pkg).unwrap();
        assert_eq!(read.manifest().id, "acme/synth");
        assert!(read.files().contains_key("src/a.c") && !read.files().contains_key("build/gen.h"));
        assert!(package(&root, "no/such").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_scan_lists_dkm_and_dks_files_by_path_and_a_missing_folder_is_empty() {
        let root = library("scan");
        let (full, empty) = two_devices();
        let dir = root.join(LIBRARY_DIR).join(&full);
        std::fs::write(dir.join("fx.dks"), b"FXSV").unwrap();
        assert_eq!(
            scan(&root, &full).unwrap(),
            vec![
                LibFile {
                    path: "acme/synth.dkm".into(),
                    size: 5
                },
                LibFile {
                    path: "fx.dks".into(),
                    size: 4
                },
                LibFile {
                    path: "test/sine.dkm".into(),
                    size: 6
                }
            ]
        );
        assert_eq!(scan(&root, &empty).unwrap(), vec![]);
        assert!(scan(&root, "../x").is_err());
        assert_eq!(read(&root, &full, "acme/synth.dkm").unwrap(), b"SYNTH");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_maps_are_the_stored_module_maps_and_the_kept_ship_maps() {
        let root = library("maps");
        let (full, empty) = two_devices();
        let dir = root.join(LIBRARY_DIR).join(&full);
        store_map(&root, &full, "acme/synth", "{\"kind\":\"module\"}").unwrap();
        store_map(&root, &full, "acme/synth", "{\"kind\":\"module\"}").unwrap(); // unchanged: not written again
        assert!(store_map(&root, &full, "../x", "{}").is_err());
        assert!(store_map(&root, &full, "acme/../../x", "{}").is_err());
        let ship = ShipRecord {
            image_id: "0123456789abcdef".into(),
            ship: "{\"kind\":\"ship\"}".into(),
            symbols: [("DKRT_STATE".to_string(), 0x4010_0000)].into(),
        };
        store_ship(&root, &full, &ship).unwrap();
        store_ship(&root, &full, &ship).unwrap(); // unchanged: not written again
        let maps = read_maps(&root, &full).unwrap();
        assert_eq!(
            maps.modules,
            vec![LibMap {
                id: "acme/synth".into(),
                json: "{\"kind\":\"module\"}".into()
            }]
        );
        assert_eq!(maps.ships, vec![ship.clone()]);
        // another device has neither
        let none = read_maps(&root, &empty).unwrap();
        assert!(none.modules.is_empty() && none.ships.is_empty());
        assert!(read_maps(&root, "../x").is_err());
        assert!(
            store_ship(
                &root,
                &full,
                &ShipRecord {
                    image_id: "../x".into(),
                    ..ship
                }
            )
            .is_err()
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_services_of_dist_are_copied_into_the_library_when_changed() {
        let root = library("services");
        let (full, empty) = two_devices();
        let dir = root.join(LIBRARY_DIR).join(&full);
        let dist = root.join(SERVICES_DIST_DIR).join(&full);
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("fx.dks"), b"FXSV").unwrap();
        std::fs::write(dist.join("notes.txt"), b"not a service").unwrap();
        let mut failures = vec![];
        copy_services(&root, &full, &dir, &mut failures);
        assert_eq!(std::fs::read(dir.join("fx.dks")).unwrap(), b"FXSV");
        // only `.dks` files are copied: the library's own notes.txt is untouched
        assert_eq!(
            std::fs::read(dir.join("notes.txt")).unwrap(),
            b"not a module"
        );
        // a changed file is written again, the .dkm files stay as they are
        std::fs::write(dist.join("fx.dks"), b"FXS2").unwrap();
        copy_services(&root, &full, &dir, &mut failures);
        assert_eq!(std::fs::read(dir.join("fx.dks")).unwrap(), b"FXS2");
        assert_eq!(std::fs::read(dir.join("acme/synth.dkm")).unwrap(), b"SYNTH");
        // no source folder for another device: nothing copied, nothing failed
        copy_services(
            &root,
            &empty,
            &root.join(LIBRARY_DIR).join(&empty),
            &mut failures,
        );
        assert!(failures.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_read_stays_inside_the_device_folder() {
        let root = library("read");
        let (full, empty) = two_devices();
        let outside = format!("../{empty}/x.dkm");
        for bad in [
            outside.as_str(),
            "digikit/../../x.dkm",
            "/etc/passwd",
            "notes.txt",
            "",
            "a//b.dkm",
        ] {
            assert!(read(&root, &full, bad).is_err(), "{bad}");
        }
        assert!(read(&root, &full, "nothing.dkm").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}

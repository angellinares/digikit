//! The folder of imported modules: the `.dkmod` packages (and `.dkm` files) the user adds in Transfer. It is a plain folder (no subfolders) in the app
//! data folder, or one the user chose in Settings (kept in `imported-modules.json` there). The page cannot do file access itself, so these commands list
//! the folder, read a file, copy a file in and move one to the Trash. A name that is not a plain file name is refused, so nothing outside the folder is reached.
//! `app_edition` tells the page which edition runs: the developer edition (feature `repo-modules`, on by default) also lists the repository's modules.
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::library::LibFile;

/// The default folder below the app data folder.
const DEFAULT_DIR: &str = "modules";
/// Where the chosen folder is kept, below the app data folder.
const CONFIG: &str = "imported-modules.json";
const EXTENSIONS: [&str; 2] = ["dkm", "dkmod"];

/// The folder in use.
#[derive(Serialize, Debug, PartialEq)]
pub struct Folder {
    pub path: String,
    /// The user chose it (false: the default below the app data folder).
    pub custom: bool,
}

/// Which edition of the app runs (what the Transfer library lists).
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Edition {
    /// The developer edition lists the repository's modules besides the imported ones.
    pub lists_repo_modules: bool,
}

pub fn edition() -> Edition {
    Edition {
        lists_repo_modules: cfg!(feature = "repo-modules"),
    }
}

fn chosen(data: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(data.join(CONFIG)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let path = PathBuf::from(value.get("folder")?.as_str()?);
    path.is_absolute().then_some(path)
}

/// The folder of imported modules (it may not exist yet).
pub fn folder(data: &Path) -> Folder {
    match chosen(data) {
        Some(path) => Folder {
            path: path.display().to_string(),
            custom: true,
        },
        None => Folder {
            path: data.join(DEFAULT_DIR).display().to_string(),
            custom: false,
        },
    }
}

/// Uses `path` (an existing folder, given as an absolute path) from now on, or the default folder again with `None`.
pub fn set_folder(data: &Path, path: Option<&Path>) -> Result<Folder, String> {
    match path {
        Some(path) => {
            if !path.is_absolute() || !path.is_dir() {
                return Err(format!("{}: not a folder", path.display()));
            }
            std::fs::create_dir_all(data).map_err(|e| format!("{}: {e}", data.display()))?;
            let text = serde_json::json!({ "folder": path.display().to_string() }).to_string();
            std::fs::write(data.join(CONFIG), text)
                .map_err(|e| format!("{}: {e}", data.join(CONFIG).display()))?;
        }
        None => match std::fs::remove_file(data.join(CONFIG)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("{}: {e}", data.join(CONFIG).display())),
        },
    }
    Ok(folder(data))
}

/// `name` as a plain file name of a `.dkm` or `.dkmod`: no folders, no `..`, no hidden files.
fn plain_name(name: &str) -> Result<&str, String> {
    let ok = !name.is_empty()
        && !name.starts_with('.')
        && !name.contains(['/', '\\', '\0'])
        && Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| EXTENSIONS.contains(&e));
    if ok {
        Ok(name)
    } else {
        Err(format!("not a module file name: {name:?}"))
    }
}

/// The `.dkm` and `.dkmod` files of the folder (it has no subfolders), by name. A missing folder is an empty list.
pub fn scan(dir: &Path) -> Result<Vec<LibFile>, String> {
    let mut out = vec![];
    match std::fs::read_dir(dir) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let meta = entry.metadata().map_err(|e| e.to_string())?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if meta.is_file() && plain_name(&name).is_ok() {
                    out.push(LibFile {
                        path: name,
                        size: meta.len(),
                    });
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

pub fn read(dir: &Path, name: &str) -> Result<Vec<u8>, String> {
    let path = dir.join(plain_name(name)?);
    std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Copies a file into the folder (made when missing) and gives its name; a file of the same name is replaced.
pub fn keep(dir: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    let path = dir.join(plain_name(name)?);
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::write(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(name.to_string())
}

/// Moves one file of the folder into `trash` (made when missing), under a free name there: nothing is deleted for good.
pub fn trash_into(dir: &Path, name: &str, trash: &Path) -> Result<(), String> {
    let path = dir.join(plain_name(name)?);
    if !path.is_file() {
        return Err(format!("{}: not a file", path.display()));
    }
    std::fs::create_dir_all(trash).map_err(|e| format!("{}: {e}", trash.display()))?;
    let (stem, ext) = (
        path.file_stem().and_then(|s| s.to_str()).unwrap_or(name),
        path.extension().and_then(|s| s.to_str()).unwrap_or(""),
    );
    let mut target = trash.join(name);
    let mut n = 1;
    while target.exists() {
        target = trash.join(format!("{stem} {n}.{ext}"));
        n += 1;
    }
    std::fs::rename(&path, &target)
        .map_err(|e| format!("{} to {}: {e}", path.display(), target.display()))
}

/// The user's Trash folder, where the platform has one that a plain move reaches (macOS `~/.Trash`, the freedesktop Trash).
fn os_trash() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        return home
            .map(|h| h.join(".Trash"))
            .ok_or("no home folder".into());
    }
    if cfg!(target_os = "linux") {
        let data = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| home.map(|h| h.join(".local/share")));
        return data
            .map(|d| d.join("Trash/files"))
            .ok_or("no home folder".into());
    }
    Err("the Trash is not available on this system: the file was kept".into())
}

/// Moves one file of the folder to the Trash.
pub fn remove(dir: &Path, name: &str) -> Result<(), String> {
    trash_into(dir, name, &os_trash()?)
}

fn data_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn dir_of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    Ok(PathBuf::from(folder(&data_dir(app)?).path))
}

/// Which edition runs.
#[tauri::command]
pub async fn app_edition() -> Edition {
    edition()
}

/// The folder of imported modules and whether the user chose it.
#[tauri::command]
pub async fn imported_folder<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<Folder, String> {
    Ok(folder(&data_dir(&app)?))
}

/// Uses the folder `path` for imported modules, or the default again with `null`.
#[tauri::command]
pub async fn imported_set_folder<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: Option<String>,
) -> Result<Folder, String> {
    set_folder(&data_dir(&app)?, path.as_deref().map(Path::new))
}

/// The `.dkm` and `.dkmod` files of the imported folder.
#[tauri::command]
pub async fn imported_scan<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<Vec<LibFile>, String> {
    let dir = dir_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || scan(&dir))
        .await
        .map_err(|e| e.to_string())?
}

/// One file of the imported folder as raw bytes.
#[tauri::command]
pub async fn imported_read<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    let dir = dir_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || read(&dir, &name).map(tauri::ipc::Response::new))
        .await
        .map_err(|e| e.to_string())?
}

/// Copies the raw body into the imported folder as the file `x-name` (percent-encoded); answers the file name.
#[tauri::command]
pub async fn imported_keep<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let bytes = crate::firmware::body(&request)?;
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .map(crate::firmware::unescape)
        .ok_or("no file name")?;
    let dir = dir_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || keep(&dir, &name, &bytes))
        .await
        .map_err(|e| e.to_string())?
}

/// Moves one file of the imported folder to the Trash (never a permanent delete).
#[tauri::command]
pub async fn imported_remove<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    name: String,
) -> Result<(), String> {
    let dir = dir_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || remove(&dir, &name))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod seam;
#[cfg(test)]
mod tests;

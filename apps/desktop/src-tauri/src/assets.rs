//! The build outputs the app reads (the wasm modules, the toolchain files, the built services and port files), by one name each. A packaged app
//! bundles them as resources (`tauri.bundle.conf.json`), which are preferred; a run from a checkout reads the build outputs there.
use std::path::{Path, PathBuf};

/// Each name and where it is in the checkout: the bundled path (relative to the resource folder) and the checkout path (relative to its root).
const TABLE: [(&str, &str); 12] = [
    ("wasm/patchkit.wasm", "apps/web/public/patchkit.wasm"),
    ("wasm/dkprof.wasm", "apps/web/public/dkprof.wasm"),
    ("wasm/dksample.wasm", "apps/web/public/dksample.wasm"),
    ("gcc-wasm/cc1.wasm", "dist/gcc-wasm/cc1.wasm"),
    ("gcc-wasm/as.wasm", "dist/gcc-wasm/as.wasm"),
    ("gcc-wasm/ld.wasm", "dist/gcc-wasm/ld.wasm"),
    ("gcc-wasm/nm.wasm", "dist/gcc-wasm/nm.wasm"),
    ("gcc-wasm/objcopy.wasm", "dist/gcc-wasm/objcopy.wasm"),
    ("gcc-wasm/toolchain.json", "dist/gcc-wasm/toolchain.json"),
    ("gcc-wasm/inputs.bin", "dist/gcc-wasm-inputs/inputs.bin"),
    ("ports", "dist/ports"),
    // `services/<device>` is not listed: see `lookup`
    ("services", "dist/modules"),
];

/// The checkout path of a name: the table's, or `dist/modules/<device>` for `services/<device>`.
fn lookup(name: &str) -> Option<String> {
    if let Some((_, rel)) = TABLE.iter().find(|(n, _)| *n == name) {
        return (name != "services").then(|| rel.to_string());
    }
    let device = name.strip_prefix("services/")?;
    (!device.is_empty()
        && device
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
    .then(|| format!("{}/{device}", TABLE[11].1))
}

pub struct Assets {
    bundled: Option<PathBuf>,
    checkout: Option<PathBuf>,
}

impl Assets {
    pub fn new(bundled: Option<PathBuf>, checkout: Option<PathBuf>) -> Self {
        Self { bundled, checkout }
    }

    /// The app's resource folder and the checkout the app runs from, where there are such.
    pub fn of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Self {
        use tauri::Manager;
        Self::new(
            app.path().resource_dir().ok(),
            digi_control::runtime_patch::find_root(None).ok(),
        )
    }

    /// The path of a file asset (`wasm/patchkit.wasm`, `gcc-wasm/cc1.wasm`, ...).
    pub fn file(&self, name: &str) -> Result<PathBuf, String> {
        self.resolve(name, false)
    }

    /// The path of a folder asset (`services/<device>`, `ports`).
    pub fn dir(&self, name: &str) -> Result<PathBuf, String> {
        self.resolve(name, true)
    }

    /// Whether the checkout's asset build is running (its marker exists): a missing file is then not absent, only not built yet.
    pub fn building(&self) -> bool {
        self.checkout
            .as_deref()
            .is_some_and(|c| pending(c).is_some())
    }

    fn resolve(&self, name: &str, dir: bool) -> Result<PathBuf, String> {
        let in_checkout = lookup(name).ok_or_else(|| format!("not an asset: {name:?}"))?;
        let exists = |p: &Path| if dir { p.is_dir() } else { p.is_file() };
        if let Some(bundled) = self.bundled.as_ref().map(|b| b.join(name))
            && exists(&bundled)
        {
            return Ok(bundled);
        }
        let Some(checkout) = &self.checkout else {
            return Err(format!(
                "{name}: not bundled with the app and no checkout to read it from"
            ));
        };
        if let Some(message) = pending(checkout) {
            return Err(message);
        }
        let path = checkout.join(in_checkout);
        if exists(&path) {
            return Ok(path);
        }
        let hint = if name.starts_with("gcc-wasm/") {
            "mise run wb:compiler"
        } else {
            "mise run wb:assets"
        };
        Err(format!("{name}: not built (build it: {hint})"))
    }
}

/// Whether the process of the marker's pid is alive (a killed build leaves its marker behind). Without a pid, it is not.
fn marker_alive(marker: &Path) -> bool {
    let Some(pid) = std::fs::read_to_string(marker)
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok())
        .filter(|p| *p > 0)
    else {
        return false;
    };
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only checks that the process exists.
        let r = unsafe { libc::kill(pid, 0) };
        r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

/// The message while the Workbench assets are being built (`out/native/run/wb-assets.pending` holds the pid of a running build), else none.
fn pending(checkout: &Path) -> Option<String> {
    marker_alive(&checkout.join("out/native/run/wb-assets.pending"))
        .then(|| "Workbench assets are still building (see out/native/run/wb-assets.log); try again when it finishes. If no build is running, delete out/native/run/wb-assets.pending.".to_string())
}

#[cfg(test)]
mod tests;

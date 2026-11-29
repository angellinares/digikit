//! The files of the WebAssembly module toolchain, for the page's compile worker: `dist/gcc-wasm/` (`patchkit:gcc-wasm`) and
//! `dist/gcc-wasm-inputs/inputs.bin` (`patchkit:gcc-wasm-inputs`) of the checkout, by name. Only the names below are served; the files are build
//! products, not in the repository. A packaged app (`pnpm --filter @digi/desktop build`, `tauri.bundle.conf.json`) bundles them as resources under `gcc-wasm/`, which `locate` prefers.
use std::path::{Path, PathBuf};

/// The served names and where each is, relative to the repository root.
const FILES: [(&str, &str); 7] = [
    ("cc1.wasm", "dist/gcc-wasm/cc1.wasm"),
    ("as.wasm", "dist/gcc-wasm/as.wasm"),
    ("ld.wasm", "dist/gcc-wasm/ld.wasm"),
    ("nm.wasm", "dist/gcc-wasm/nm.wasm"),
    ("objcopy.wasm", "dist/gcc-wasm/objcopy.wasm"),
    ("toolchain.json", "dist/gcc-wasm/toolchain.json"),
    ("inputs.bin", "dist/gcc-wasm-inputs/inputs.bin"),
];

/// The file for a served name; any other name is refused.
pub fn toolchain_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    FILES
        .iter()
        .find(|(n, _)| *n == name)
        .map(|(_, rel)| root.join(rel))
        .ok_or_else(|| format!("not a toolchain file: {name:?}"))
}

/// Where `name` is: in the app's bundled resources (`gcc-wasm/NAME`, `gcc-wasm/inputs.bin`) when the bundle has it, else in the checkout.
fn locate(resources: Option<&Path>, root: Option<&Path>, name: &str) -> Result<PathBuf, String> {
    // the name check is the same for both places
    let in_checkout = root.map(|r| toolchain_path(r, name)).transpose()?;
    if let Some(dir) = resources {
        if FILES.iter().any(|(n, _)| *n == name) {
            let bundled = dir.join("gcc-wasm").join(name);
            if bundled.is_file() {
                return Ok(bundled);
            }
        } else {
            return Err(format!("not a toolchain file: {name:?}"));
        }
    }
    in_checkout
        .ok_or_else(|| format!("{name}: not bundled with the app and no checkout to read it from"))
}

fn read(resources: Option<&Path>, root: Option<&Path>, name: &str) -> Result<Vec<u8>, String> {
    let path = locate(resources, root, name)?;
    std::fs::read(&path).map_err(|e| {
        format!(
            "{}: {e} (build it: pnpm nx:pilot run patchkit:gcc-wasm-inputs)",
            path.display()
        )
    })
}

/// One toolchain file as raw bytes.
#[tauri::command]
pub async fn toolchain_file<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    use tauri::Manager;
    let resources = app.path().resource_dir().ok();
    tauri::async_runtime::spawn_blocking(move || {
        let root = digi_control::runtime_patch::find_root(None).ok();
        read(resources.as_deref(), root.as_deref(), &name).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_listed_names_are_served_and_each_stays_below_the_root() {
        let root = Path::new("/repo");
        assert_eq!(
            toolchain_path(root, "cc1.wasm").unwrap(),
            Path::new("/repo/dist/gcc-wasm/cc1.wasm")
        );
        assert_eq!(
            toolchain_path(root, "inputs.bin").unwrap(),
            Path::new("/repo/dist/gcc-wasm-inputs/inputs.bin")
        );
        for (name, rel) in FILES {
            assert_eq!(toolchain_path(root, name).unwrap(), root.join(rel));
        }
        for bad in [
            "../cc1.wasm",
            "dist/gcc-wasm/cc1.wasm",
            "/etc/passwd",
            "",
            "cc2.wasm",
        ] {
            assert!(toolchain_path(root, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_bundled_file_wins_over_the_checkout() {
        let dir =
            std::env::temp_dir().join(format!("digi-toolchain-bundle-{}", std::process::id()));
        let resources = dir.join("res");
        let root = dir.join("root");
        std::fs::create_dir_all(resources.join("gcc-wasm")).unwrap();
        std::fs::create_dir_all(root.join("dist/gcc-wasm")).unwrap();
        std::fs::write(root.join("dist/gcc-wasm/as.wasm"), b"checkout").unwrap();
        // no bundled file: the checkout's
        assert_eq!(
            locate(Some(&resources), Some(&root), "as.wasm").unwrap(),
            root.join("dist/gcc-wasm/as.wasm")
        );
        std::fs::write(resources.join("gcc-wasm/as.wasm"), b"bundled").unwrap();
        assert_eq!(
            locate(Some(&resources), Some(&root), "as.wasm").unwrap(),
            resources.join("gcc-wasm/as.wasm")
        );
        // inputs.bin sits in the same folder in a bundle
        std::fs::write(resources.join("gcc-wasm/inputs.bin"), b"x").unwrap();
        assert_eq!(
            locate(Some(&resources), None, "inputs.bin").unwrap(),
            resources.join("gcc-wasm/inputs.bin")
        );
        assert!(locate(Some(&resources), None, "../as.wasm").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_missing_file_says_how_to_get_it() {
        let root = std::env::temp_dir().join(format!("digi-toolchain-test-{}", std::process::id()));
        let err = read(None, Some(&root), "cc1.wasm").unwrap_err();
        assert!(err.contains("patchkit:gcc-wasm-inputs"), "{err}");
    }
}

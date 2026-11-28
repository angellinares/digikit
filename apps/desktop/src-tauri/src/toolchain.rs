//! The files of the WebAssembly module toolchain, for the page's compile worker: `dist/gcc-wasm/` (`patchkit:gcc-wasm-fetch`) and
//! `dist/gcc-wasm-inputs/inputs.bin` (`patchkit:gcc-wasm-inputs`) of the checkout, by name. Only the names below are served; the files are build
//! products, not in the repository. A packaged app would bundle them as resources and point `toolchain_path` there.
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

fn read(root: &Path, name: &str) -> Result<Vec<u8>, String> {
    let path = toolchain_path(root, name)?;
    std::fs::read(&path).map_err(|e| {
        format!(
            "{}: {e} (fetch it: pnpm nx:pilot run patchkit:gcc-wasm-inputs)",
            path.display()
        )
    })
}

/// One toolchain file as raw bytes.
#[tauri::command]
pub async fn toolchain_file(name: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = digi_control::runtime_patch::find_root(None)?;
        read(&root, &name).map(tauri::ipc::Response::new)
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
    fn a_missing_file_says_how_to_get_it() {
        let root = std::env::temp_dir().join(format!("digi-toolchain-test-{}", std::process::id()));
        let err = read(&root, "cc1.wasm").unwrap_err();
        assert!(err.contains("patchkit:gcc-wasm-inputs"), "{err}");
    }
}

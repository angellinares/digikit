use super::*;
use crate::build::module_files::ModuleFiles;
use crate::build::module_files::{DirFiles, MapFiles};
use std::collections::BTreeMap;
use std::path::PathBuf;

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn options() -> Result<String> {
    let path = root().join("sdk/proto/dk/options.proto");
    std::fs::read_to_string(&path).map_err(|e| err!("{}: {e}", path.display()))
}

/// The files of the module folder under `workbench*`, as a package in memory holds them (path to bytes).
fn package_files(dir: &std::path::Path) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    for name in ["module.toml", "workbench.toml"] {
        out.insert(name.to_string(), std::fs::read(dir.join(name)).unwrap());
    }
    for name in DirFiles(dir).names("workbench") {
        if name.ends_with(".proto") {
            out.insert(
                format!("workbench/{name}"),
                std::fs::read(dir.join("workbench").join(&name)).unwrap(),
            );
        }
    }
    out
}

const SETTINGS_A: &str = "tests/fixtures/modules/settings-a";

#[test]
fn a_package_in_memory_gives_the_files_the_native_build_writes() {
    let dir = root().join(SETTINGS_A);
    let files = package_files(&dir);
    let memory = generate(
        &MapFiles(&files),
        &options,
        "test/settings-a",
        Some("Boot settings"),
    )
    .unwrap()
    .unwrap();
    let on_disk = generate(
        &DirFiles(&dir),
        &options,
        "test/settings-a",
        Some("Boot settings"),
    )
    .unwrap()
    .unwrap();
    assert_eq!(memory.files, on_disk.files);
    assert_eq!(memory.digest, on_disk.digest);
    let names: Vec<&str> = memory.files.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(
        names,
        [
            "workbench_descriptor.h",
            "workbench_queries.h",
            "workbench_queries.c"
        ]
    );
    assert_eq!(memory.query_source.as_deref(), Some("workbench_queries.c"));
    assert!(memory.runtime_floor >= crate::sdkgen::workbench_queries_runtime());
    assert!(memory.descriptor.as_ref().is_some_and(|d| !d.is_empty()));
    // the native build's include folder holds the same text
    let header =
        super::super::Header::read(&root(), &dir, "test/settings-a", Some("Boot settings"))
            .unwrap()
            .unwrap();
    for (name, text) in &memory.files {
        assert_eq!(
            &std::fs::read_to_string(header.dir().join(name)).unwrap(),
            text,
            "{name}"
        );
    }
    assert_eq!(header.digest(), &memory.digest);
}

#[test]
fn a_module_with_no_declaration_has_no_generated_files() {
    let files: BTreeMap<String, Vec<u8>> = [("module.toml".to_string(), b"x".to_vec())]
        .into_iter()
        .collect();
    assert!(
        generate(&MapFiles(&files), &options, "a/b", Some("B"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn a_package_with_a_broken_declaration_names_the_file() {
    let mut files = BTreeMap::new();
    files.insert(
        "workbench.toml".to_string(),
        b"[workbench]\nversion = 9\n".to_vec(),
    );
    let e = generate(&MapFiles(&files), &options, "a/b", Some("B"))
        .err()
        .unwrap();
    assert!(e.0.starts_with("workbench.toml: "), "{}", e.0);
}

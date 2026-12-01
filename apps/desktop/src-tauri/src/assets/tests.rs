use super::*;

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("digi-assets-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(path: &Path, bytes: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn assets_are_pending_only_while_the_marker_exists() {
    let root = scratch("pending");
    assert_eq!(pending(&root), None);
    let run = root.join("out/native/run");
    std::fs::create_dir_all(&run).unwrap();
    assert_eq!(pending(&root), None);
    std::fs::write(run.join("wb-assets.pending"), b"").unwrap();
    assert_eq!(pending(&root), None, "no pid: not building");
    std::fs::write(
        run.join("wb-assets.pending"),
        std::process::id().to_string(),
    )
    .unwrap();
    assert!(pending(&root).unwrap().contains("still building"));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn building_follows_the_marker_of_the_checkout() {
    let root = scratch("building");
    assert!(!Assets::new(None, Some(root.clone())).building());
    write(
        &root.join("out/native/run/wb-assets.pending"),
        std::process::id().to_string().as_bytes(),
    );
    assert!(Assets::new(None, Some(root.clone())).building());
    assert!(!Assets::new(None, None).building());
    std::fs::remove_dir_all(&root).unwrap();
}

#[cfg(unix)]
#[test]
fn a_marker_of_a_dead_process_is_not_building() {
    let root = scratch("dead");
    let mut child = std::process::Command::new("true").spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    write(
        &root.join("out/native/run/wb-assets.pending"),
        pid.to_string().as_bytes(),
    );
    assert!(!Assets::new(None, Some(root.clone())).building());
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn a_bundled_asset_wins_over_the_checkout() {
    let dir = scratch("bundled");
    let (resources, root) = (dir.join("res"), dir.join("root"));
    write(&root.join("dist/gcc-wasm/as.wasm"), b"checkout");
    let assets = Assets::new(Some(resources.clone()), Some(root.clone()));
    // not bundled: the checkout's
    assert_eq!(
        assets.file("gcc-wasm/as.wasm").unwrap(),
        root.join("dist/gcc-wasm/as.wasm")
    );
    write(&resources.join("gcc-wasm/as.wasm"), b"bundled");
    assert_eq!(
        assets.file("gcc-wasm/as.wasm").unwrap(),
        resources.join("gcc-wasm/as.wasm")
    );
    // a bundle alone serves it, folders too
    write(&resources.join("services/dn2/fx.dks"), b"x");
    let bundle = Assets::new(Some(resources.clone()), None);
    assert_eq!(
        bundle.dir("services/dn2").unwrap(),
        resources.join("services/dn2")
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn the_checkout_serves_what_the_table_maps() {
    let root = scratch("checkout");
    write(&root.join("apps/web/public/patchkit.wasm"), b"p");
    write(&root.join("dist/gcc-wasm-inputs/inputs.bin"), b"i");
    std::fs::create_dir_all(root.join("dist/modules/dt2")).unwrap();
    std::fs::create_dir_all(root.join("dist/ports")).unwrap();
    let assets = Assets::new(None, Some(root.clone()));
    assert_eq!(
        assets.file("wasm/patchkit.wasm").unwrap(),
        root.join("apps/web/public/patchkit.wasm")
    );
    assert_eq!(
        assets.file("gcc-wasm/inputs.bin").unwrap(),
        root.join("dist/gcc-wasm-inputs/inputs.bin")
    );
    assert_eq!(
        assets.dir("services/dt2").unwrap(),
        root.join("dist/modules/dt2")
    );
    assert_eq!(assets.dir("ports").unwrap(), root.join("dist/ports"));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn only_the_listed_names_are_served() {
    let root = scratch("unknown");
    let assets = Assets::new(None, Some(root.clone()));
    for bad in [
        "../cc1.wasm",
        "dist/gcc-wasm/cc1.wasm",
        "/etc/passwd",
        "",
        "gcc-wasm/cc2.wasm",
        "services",
        "services/",
        "services/../x",
        "services/DN2",
    ] {
        let err = assets.file(bad).unwrap_err();
        assert!(err.starts_with("not an asset"), "{bad}: {err}");
    }
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn a_missing_asset_says_how_to_build_it() {
    let root = scratch("missing");
    let assets = Assets::new(None, Some(root.clone()));
    let err = assets.file("gcc-wasm/cc1.wasm").unwrap_err();
    assert!(
        err.contains("not built") && err.contains("mise run wb:compiler"),
        "{err}"
    );
    let err = assets.file("wasm/dkprof.wasm").unwrap_err();
    assert!(err.contains("mise run wb:assets"), "{err}");
    let err = assets.dir("ports").unwrap_err();
    assert!(err.contains("mise run wb:assets"), "{err}");
    // while the assets are building, that is what is said
    write(
        &root.join("out/native/run/wb-assets.pending"),
        std::process::id().to_string().as_bytes(),
    );
    assert!(
        assets
            .file("wasm/dkprof.wasm")
            .unwrap_err()
            .contains("still building")
    );
    let none = Assets::new(None, None);
    assert!(
        none.file("wasm/dkprof.wasm")
            .unwrap_err()
            .contains("no checkout")
    );
    std::fs::remove_dir_all(&root).unwrap();
}

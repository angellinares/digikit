use super::*;

fn scratch(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("digi-imported-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_name_that_leaves_the_folder_is_refused_everywhere() {
    let dir = scratch("names");
    for bad in [
        "../x.dkm",
        "a/b.dkmod",
        "a\\b.dkm",
        "/etc/passwd.dkm",
        "..",
        ".hidden.dkm",
        "",
        "notes.txt",
        "pkg.dkmod.exe",
        "nul\0.dkm",
    ] {
        assert!(read(&dir, bad).is_err(), "read {bad:?}");
        assert!(keep(&dir, bad, b"x").is_err(), "keep {bad:?}");
        assert!(
            trash_into(&dir, bad, &dir.join("t")).is_err(),
            "trash {bad:?}"
        );
    }
    assert!(!dir.parent().unwrap().join("x.dkm").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_name_with_a_folder_is_refused_even_when_that_folder_exists() {
    let root = scratch("subfolder");
    let dir = root.join("modules");
    std::fs::create_dir_all(dir.join("sub")).unwrap();
    std::fs::write(dir.join("sub/x.dkm"), b"INNER").unwrap();
    std::fs::write(root.join("up.dkm"), b"OUTER").unwrap();
    assert!(read(&dir, "sub/x.dkm").is_err());
    assert!(read(&dir, "../up.dkm").is_err());
    assert!(keep(&dir, "sub/y.dkm", b"x").is_err());
    assert!(keep(&dir, "../w.dkm", b"x").is_err());
    assert!(trash_into(&dir, "sub/x.dkm", &root.join("t")).is_err());
    assert!(trash_into(&dir, "../up.dkm", &root.join("t")).is_err());
    assert!(root.join("up.dkm").exists());
    assert!(!dir.join("sub/y.dkm").exists());
    assert!(!root.join("w.dkm").exists());
    assert!(dir.join("sub/x.dkm").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_file_is_copied_in_listed_read_and_moved_to_the_trash_and_a_missing_folder_is_empty() {
    let root = scratch("files");
    let dir = root.join("modules");
    assert_eq!(scan(&dir).unwrap(), vec![]);
    assert_eq!(keep(&dir, "demo.dkmod", b"PACKAGE").unwrap(), "demo.dkmod");
    keep(&dir, "a.dkm", b"DKM").unwrap();
    std::fs::write(dir.join("notes.txt"), b"not a module").unwrap();
    std::fs::create_dir(dir.join("sub.dkm")).unwrap(); // a folder with a module's name is no file
    assert_eq!(
        scan(&dir).unwrap(),
        vec![
            LibFile {
                path: "a.dkm".into(),
                size: 3
            },
            LibFile {
                path: "demo.dkmod".into(),
                size: 7
            },
        ]
    );
    assert_eq!(read(&dir, "demo.dkmod").unwrap(), b"PACKAGE");
    keep(&dir, "demo.dkmod", b"NEW").unwrap();
    assert_eq!(read(&dir, "demo.dkmod").unwrap(), b"NEW");
    let trash = root.join("trash");
    trash_into(&dir, "demo.dkmod", &trash).unwrap();
    assert!(read(&dir, "demo.dkmod").is_err());
    assert_eq!(
        std::fs::read(trash.join("demo.dkmod")).unwrap(),
        b"NEW",
        "moved, not deleted"
    );
    keep(&dir, "demo.dkmod", b"AGAIN").unwrap();
    trash_into(&dir, "demo.dkmod", &trash).unwrap();
    assert_eq!(
        std::fs::read(trash.join("demo 1.dkmod")).unwrap(),
        b"AGAIN",
        "a taken name is not overwritten"
    );
    assert!(
        trash_into(&dir, "demo.dkmod", &trash).is_err(),
        "a missing file is an error"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn the_folder_is_the_default_until_the_user_chooses_one_and_again_after_use_default() {
    let data = scratch("folder");
    let chosen_dir = scratch("chosen");
    let default = folder(&data);
    assert_eq!(default.path, data.join("modules").display().to_string());
    assert!(!default.custom);

    let set = set_folder(&data, Some(&chosen_dir)).unwrap();
    assert_eq!(
        set,
        Folder {
            path: chosen_dir.display().to_string(),
            custom: true
        }
    );
    assert_eq!(folder(&data), set, "kept for the next start");

    assert!(set_folder(&data, Some(Path::new("relative/dir"))).is_err());
    assert!(set_folder(&data, Some(&data.join("missing"))).is_err());
    std::fs::write(chosen_dir.join("a.dkm"), b"DKM").unwrap();
    assert!(set_folder(&data, Some(&chosen_dir.join("a.dkm"))).is_err());
    assert_eq!(folder(&data), set, "a refused folder changes nothing");

    assert_eq!(set_folder(&data, None).unwrap(), default);
    assert_eq!(set_folder(&data, None).unwrap(), default, "again is fine");
    let _ = std::fs::remove_dir_all(&data);
    let _ = std::fs::remove_dir_all(&chosen_dir);
}

#[test]
fn a_chosen_folder_that_is_not_absolute_in_the_config_is_ignored() {
    let data = scratch("badconfig");
    std::fs::write(data.join(CONFIG), r#"{"folder":"relative"}"#).unwrap();
    assert!(!folder(&data).custom);
    std::fs::write(data.join(CONFIG), "not json").unwrap();
    assert!(!folder(&data).custom);
    let _ = std::fs::remove_dir_all(&data);
}

#[test]
fn the_edition_follows_the_build_feature() {
    assert_eq!(edition().lists_repo_modules, cfg!(feature = "repo-modules"));
    assert_eq!(
        serde_json::to_string(&edition()).unwrap(),
        format!(
            r#"{{"listsRepoModules":{}}}"#,
            cfg!(feature = "repo-modules")
        )
    );
}

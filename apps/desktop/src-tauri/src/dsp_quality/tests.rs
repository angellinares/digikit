use super::*;

#[test]
fn catalog_distinguishes_rig_and_fixture_only_modules_without_building() {
    let checkout = tempfile::tempdir().unwrap();
    let root = checkout.path();
    for (id, name, kind, case) in [
        ("acme/a", "Zither", "machine", "case.toml"),
        ("acme/z", "Delay", "fx", "case.toml"),
        ("acme/no-rig", "Source Only", "machine", "rig.rig.test.ts"),
        ("acme/tool", "Tool", "raw", "case.toml"),
        ("test/fixture", "Fixture", "machine", "case.toml"),
    ] {
        let (category, _) = id.split_once('/').unwrap();
        let module = root.join("modules").join(id);
        let rig = module.join("tests/rig");
        fs::create_dir_all(&rig).unwrap();
        fs::write(rig.join(case), "").unwrap();
        fs::write(
            module.join("module.toml"),
            format!(
                "[module]\nid = \"{id}\"\nname = \"{name}\"\ntype = \"{kind}\"\ncategory = \"{category}\"\n\
                 version = \"0.1.0\"\nauthor = \"{category}\"\nstatus = \"experimental\"\nsummary = \"A test module\"\n\
                 [[object]]\npath = \"absent.dko\"\nplace = \"example\"\nsources = [\"absent.c\"]\n"
            ),
        )
        .unwrap();
    }
    assert_eq!(
        modules(root).unwrap(),
        [
            DspQualityModule {
                id: "acme/z".into(),
                name: "Delay".into(),
                has_rig_cases: true,
            },
            DspQualityModule {
                id: "acme/no-rig".into(),
                name: "Source Only".into(),
                has_rig_cases: false
            },
            DspQualityModule {
                id: "acme/a".into(),
                name: "Zither".into(),
                has_rig_cases: true
            },
        ]
    );
}

#[test]
fn module_id_is_two_safe_components() {
    assert!(valid_module_id("acme/short-delay"));
    assert!(valid_module_id("acme/lfo_shapes_1"));
    for id in [
        "effect",
        "/effect",
        "acme/",
        "a/b/c",
        "../effect",
        "a/..",
        "--out/a",
        "a/b c",
        "a/é",
        "A/b",
        r"a\b/c",
    ] {
        assert!(!valid_module_id(id), "{id:?}");
    }
}

#[test]
fn reservations_keep_existing_reports() {
    let state = tempfile::tempdir().unwrap();
    let runs = state.path().canonicalize().unwrap().join("runs");
    let first = reserve_folder(&runs).unwrap();
    let report = first.join("quality.json");
    fs::write(&report, "first run").unwrap();

    let second = reserve_folder(&runs).unwrap();
    assert_ne!(first, second);
    assert!(second.starts_with(&runs));
    assert!(second.is_dir());
    assert_eq!(fs::read_to_string(report).unwrap(), "first run");
}

#[test]
fn a_failed_outcome_is_a_report_and_a_wrong_module_is_an_error() {
    let checkout = tempfile::tempdir().unwrap();
    let folder = checkout.path().canonicalize().unwrap();
    let report = folder.join("quality.json");
    let module = "acme/short-delay";
    assert!(check_report(&folder, module).is_err());
    fs::write(&report, "{").unwrap();
    assert!(check_report(&folder, module).is_err());
    fs::write(
        &report,
        format!(r#"{{"schema":"dk.module-quality/1","module":"{module}","outcome":"fail"}}"#),
    )
    .unwrap();
    assert!(check_report(&folder, module).is_ok());
    assert!(check_report(&folder, "acme/long-delay").is_err());
}

#[test]
fn history_keeps_matching_runs_in_stable_newest_first_order() {
    use std::time::Duration;

    let state = tempfile::tempdir().unwrap();
    let state_dir = state.path().canonicalize().unwrap();
    let module = "acme/delay";
    let runs = state_dir.join("runs");
    assert!(reports(&runs, module).unwrap().is_empty());
    fs::create_dir_all(&runs).unwrap();
    let write = |name: &str, id: &str, outcome: &str, seconds| {
        let folder = runs.join(name);
        fs::create_dir_all(&folder).unwrap();
        let file = File::create(folder.join("quality.json")).unwrap();
        serde_json::to_writer(
            &file,
            &serde_json::json!({
                "schema": "dk.module-quality/1",
                "module": id,
                "outcome": outcome,
                "scope": "declarative SHARC rig checks",
                "sampleRate": 48000,
                "files": [],
                "comparisons": [],
                "diagnostics": [],
            }),
        )
        .unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
        folder
    };
    let c = write("c", module, "pass", 10);
    let a = write("a", module, "fail", 10);
    let b = write("b", module, "pass", 20);
    write("unrelated", "acme/other", "pass", 30);
    write("invalid", module, "pending", 30);
    write("unrelated/nested", module, "pass", 30);
    let incomplete = write("incomplete", module, "pass", 40);
    fs::write(
        incomplete.join("quality.json"),
        format!(r#"{{"schema":"dk.module-quality/1","module":"{module}","outcome":"pass"}}"#),
    )
    .unwrap();
    let large = write("large", module, "pass", 30);
    File::options()
        .write(true)
        .open(large.join("quality.json"))
        .unwrap()
        .set_len(REPORT_LIMIT + 1)
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&b, runs.join("linked-folder")).unwrap();
        let linked = runs.join("linked-file");
        fs::create_dir(&linked).unwrap();
        symlink(b.join("quality.json"), linked.join("quality.json")).unwrap();
    }
    let discovered: Vec<_> = reports(&runs, module)
        .unwrap()
        .into_iter()
        .map(|run| (run.folder, run.outcome))
        .collect();
    assert_eq!(
        discovered,
        [(b, "pass".into()), (a, "fail".into()), (c, "pass".into())]
    );
}

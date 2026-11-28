use super::*;

#[test]
fn history_report_is_published_after_requested_exports() {
    let out = std::env::temp_dir().join(format!("dsp-quality-formats-{}", std::process::id()));
    fs::create_dir(&out).unwrap();
    let _dir = TestDir(out.clone());
    let report = json!({
        "schema": "dk.module-quality/1",
        "module": "fixture",
        "outcome": "pass",
        "baseline": {"status": "pass", "cases": []},
        "files": [], "comparisons": [], "diagnostics": [],
    });
    let formats = [Format::Json, Format::Markdown, Format::Html];
    let html = out.join(Format::Html.filename());
    fs::create_dir(&html).unwrap();
    assert!(write_formats(&report, &out, &formats).is_err());
    assert!(!out.join(Format::Json.filename()).exists());
    fs::remove_dir(&html).unwrap();

    let files = write_formats(&report, &out, &formats).unwrap();
    let read = |format| fs::read_to_string(&files[&format]).unwrap();
    assert_eq!(read(Format::Markdown), format::markdown(&report));
    assert_eq!(read(Format::Html), format::html(&report, &out));
    assert_eq!(
        serde_json::from_str::<Value>(&read(Format::Json)).unwrap(),
        report
    );
    assert_eq!(fs::read_dir(&out).unwrap().count(), 3);
}

#[test]
fn an_unknown_module_still_publishes_a_failed_report() {
    let out = std::env::temp_dir().join(format!("dsp-quality-missing-{}", std::process::id()));
    fs::create_dir(&out).unwrap();
    let _dir = TestDir(out.clone());
    let module = "absent/module";
    let run = write_report(
        &out,
        module,
        &out,
        &[Format::Json],
        Attachments::default(),
        None,
    )
    .expect("failed checks still publish a report");
    let report: Value =
        serde_json::from_str(&fs::read_to_string(&run.files()[&Format::Json]).unwrap()).unwrap();
    assert!(!run.passed());
    assert_eq!(report["module"], module);
    assert_eq!(report["outcome"], "fail");
    assert!(
        report["diagnostics"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
    );
}

struct TestDir(PathBuf);

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

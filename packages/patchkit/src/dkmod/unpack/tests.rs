use super::*;
use crate::dkmod::archive;
use crate::dkmod::pack::{
    pack,
    tests::{MODULE, files},
};

fn listing(files: &[(&str, &[u8])]) -> String {
    let mut s = String::from(
        "id = \"em/demo\"\nversion = \"0.1.0\"\nauthor = \"em\"\ntype = \"machine\"\n\n[files]\n",
    );
    for (p, d) in files {
        s.push_str(&format!("\"{p}\" = \"{}\"\n", sha256_hex(d)));
    }
    s
}

/// An archive of `package.toml` (the listing of `listed`, edited by `edit`) and the `actual` entries.
fn archive_of(
    listed: &[(&str, &[u8])],
    actual: &[(&str, &[u8])],
    edit: impl Fn(String) -> String,
) -> Vec<u8> {
    let mut e = vec![(PACKAGE.to_string(), edit(listing(listed)).into_bytes())];
    e.extend(actual.iter().map(|(p, d)| (p.to_string(), d.to_vec())));
    archive::write(&e).unwrap()
}

const M: &[u8] = MODULE.as_bytes();

#[test]
fn a_clean_package_is_read() {
    let a = archive_of(&[("module.toml", M)], &[("module.toml", M)], |s| s);
    assert!(Dkmod::read(&a).is_ok());
}

#[test]
fn a_changed_file_fails_its_hash() {
    let a = archive_of(
        &[("module.toml", M), ("a", b"1")],
        &[("module.toml", M), ("a", b"2")],
        |s| s,
    );
    assert!(Dkmod::read(&a).unwrap_err().0.contains("sha256"));
}

#[test]
fn an_extra_or_a_missing_file_is_refused() {
    let extra = archive_of(
        &[("module.toml", M)],
        &[("module.toml", M), ("x", b"1")],
        |s| s,
    );
    assert!(Dkmod::read(&extra).unwrap_err().0.contains("not listed"));
    let missing = archive_of(
        &[("module.toml", M), ("x", b"1")],
        &[("module.toml", M)],
        |s| s,
    );
    assert!(Dkmod::read(&missing).unwrap_err().0.contains("missing"));
}

#[test]
fn an_unsafe_path_is_refused() {
    for name in ["../x", "/x", "a/../x", "a\\x", "d/"] {
        let a = archive_of(
            &[("module.toml", M), (name, b"1")],
            &[("module.toml", M), (name, b"1")],
            |s| s,
        );
        assert!(Dkmod::read(&a).unwrap_err().0.contains("unsafe"), "{name}");
    }
}

#[test]
fn the_author_core_and_the_type_framework_are_refused() {
    let core = MODULE.replace("author = \"em\"", "author = \"core\"");
    let a = archive_of(
        &[("module.toml", core.as_bytes())],
        &[("module.toml", core.as_bytes())],
        |s| s,
    );
    assert!(Dkmod::read(&a).unwrap_err().0.contains("core"));
    let fw = MODULE.replace("machine", "framework");
    let a = archive_of(
        &[("module.toml", fw.as_bytes())],
        &[("module.toml", fw.as_bytes())],
        |s| s,
    );
    assert!(Dkmod::read(&a).unwrap_err().0.contains("framework"));
}

#[test]
fn a_package_id_that_is_not_the_modules_is_refused() {
    let a = archive_of(&[("module.toml", M)], &[("module.toml", M)], |s| {
        s.replace("em/demo", "em/other")
    });
    assert!(
        Dkmod::read(&a)
            .unwrap_err()
            .0
            .contains("not the module's id")
    );
}

#[test]
fn a_page_entry_needs_its_page_record_and_the_other_way() {
    let with = pack(&files(), Some(b"js")).unwrap();
    assert!(Dkmod::read(&with).is_ok());
    let a = archive_of(
        &[("module.toml", M), (PAGE, b"js")],
        &[("module.toml", M), (PAGE, b"js")],
        |s| s,
    );
    assert!(Dkmod::read(&a).unwrap_err().0.contains("[page]"));
    let b = archive_of(&[("module.toml", M)], &[("module.toml", M)], |s| {
        s + "\n[page]\nsha256 = \"00\"\n"
    });
    assert!(Dkmod::read(&b).unwrap_err().0.contains("[page]"));
}

#[test]
fn a_file_that_is_no_archive_is_refused() {
    assert!(Dkmod::read(b"not a zip at all, not even close").is_err());
}

#[test]
fn the_files_bundle_gives_each_file_by_its_index_entry() {
    let a = archive_of(
        &[("module.toml", M), ("src/a.c", b"int a;"), ("b", b"")],
        &[("module.toml", M), ("src/a.c", b"int a;"), ("b", b"")],
        |s| s,
    );
    let out = Dkmod::read(&a).unwrap().files_bundle();
    let n = u32::from_le_bytes(out[..4].try_into().unwrap()) as usize;
    let index: serde_json::Value = serde_json::from_slice(&out[4..4 + n]).unwrap();
    let data = &out[4 + n..];
    let get = |path: &str| {
        let [off, len] = [0, 1].map(|i| index[path][i].as_u64().unwrap() as usize);
        &data[off..off + len]
    };
    assert_eq!(get("module.toml"), M);
    assert_eq!(get("src/a.c"), b"int a;");
    assert_eq!(get("b"), b"");
    assert!(index.get("package.toml").is_none());
}

#[test]
fn the_summary_carries_the_manifest_of_the_module() {
    let full = "[module]\nid = \"em/demo\"\nversion = \"0.1.0\"\nname = \"Demo\"\ncategory = \"test\"\ntype = \"raw\"\nauthor = \"em\"\nstatus = \"experimental\"\nsummary = \"s\"\nports = [\"dn2-1.12\"]\n";
    let a = archive_of(
        &[("module.toml", full.as_bytes())],
        &[("module.toml", full.as_bytes())],
        |s| s,
    );
    let json: serde_json::Value =
        serde_json::from_str(&Dkmod::read(&a).unwrap().summary_json()).unwrap();
    assert_eq!(json["manifest"]["ports"][0], "dn2-1.12");
    // a manifest that does not parse for the listing is null, not an error of the read
    let a = archive_of(&[("module.toml", M)], &[("module.toml", M)], |s| s);
    let json: serde_json::Value =
        serde_json::from_str(&Dkmod::read(&a).unwrap().summary_json()).unwrap();
    assert!(json["manifest"].is_null());
}

#[test]
fn a_files_bundle_reads_back_to_its_files() {
    let mut files = BTreeMap::new();
    files.insert("module.toml".to_string(), M.to_vec());
    files.insert("src/a.c".to_string(), b"int a;".to_vec());
    let a = pack(&files, None).unwrap();
    let bundle = Dkmod::read(&a).unwrap().files_bundle();
    assert_eq!(
        &Dkmod::files_from_bundle(&bundle).unwrap(),
        Dkmod::read(&a).unwrap().files()
    );
    assert!(Dkmod::files_from_bundle(&bundle[..bundle.len() - 1]).is_err());
}

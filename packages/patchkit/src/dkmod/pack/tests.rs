use super::*;
use crate::dkmod::{Dkmod, PAGE};

pub(crate) const MODULE: &str = "[module]\nid = \"em/demo\"\nversion = \"0.1.0\"\nname = \"Demo\"\ntype = \"machine\"\nauthor = \"em\"\n";

pub(crate) fn files() -> BTreeMap<String, Vec<u8>> {
    [
        ("module.toml", MODULE.as_bytes().to_vec()),
        ("src/dsp/demo.s", b"// demo\n".to_vec()),
        ("README.md", b"# Demo\n".to_vec()),
    ]
    .into_iter()
    .map(|(p, d)| (p.to_string(), d))
    .collect()
}

#[test]
fn the_same_files_give_the_same_bytes() {
    assert_eq!(
        pack(&files(), Some(b"export{}")).unwrap(),
        pack(&files(), Some(b"export{}")).unwrap()
    );
}

#[test]
fn a_package_reads_back_with_its_files_and_page() {
    let bytes = pack(&files(), Some(b"export default 1")).unwrap();
    let d = Dkmod::read(&bytes).unwrap();
    assert_eq!(d.files(), &files());
    assert_eq!(d.page(), Some(&b"export default 1"[..]));
    assert_eq!(d.manifest().id, "em/demo");
    assert!(d.manifest().files.contains_key(PAGE));
}

#[test]
fn a_package_without_a_page_has_none() {
    let d = Dkmod::read(&pack(&files(), None).unwrap()).unwrap();
    assert!(d.page().is_none() && d.manifest().page_sha256().is_none());
}

#[test]
fn the_page_name_belongs_to_the_package() {
    let mut f = files();
    f.insert(PAGE.into(), b"x".to_vec());
    assert!(pack(&f, None).is_err());
}

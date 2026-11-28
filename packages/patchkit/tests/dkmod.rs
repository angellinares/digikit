//! `patchkit dkmod`: export is deterministic, and import restores the exported folder (without `build/` and junk files).

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const MODULE: &str = "[module]\nid = \"em/demo\"\nversion = \"0.1.0\"\nname = \"Demo\"\ntype = \"machine\"\nauthor = \"em\"\n";

fn patchkit(root: &Path, modules: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_patchkit"))
        .arg("--root")
        .arg(root)
        .args(args)
        .env("PATCHKIT_MODULES", modules)
        .output()
        .unwrap()
}

fn tree(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = vec![];
    for e in std::fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            out.extend(tree(&p));
        } else {
            out.push((p.clone(), std::fs::read(&p).unwrap()));
        }
    }
    out.sort();
    out
}

#[test]
fn export_is_deterministic_and_import_restores_the_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, src, dest) = (
        tmp.path().join("root"),
        tmp.path().join("src"),
        tmp.path().join("dest"),
    );
    let demo = src.join("demo");
    std::fs::create_dir_all(demo.join("src/dsp")).unwrap();
    std::fs::create_dir_all(demo.join("build")).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(demo.join("module.toml"), MODULE).unwrap();
    std::fs::write(demo.join("src/dsp/demo.s"), "// demo\n").unwrap();
    std::fs::write(demo.join("README.md"), "# Demo\n").unwrap();
    std::fs::write(demo.join("build/demo.dko.json"), "{}").unwrap();
    std::fs::write(demo.join(".DS_Store"), "junk").unwrap();

    let (a, b) = (tmp.path().join("a.dkmod"), tmp.path().join("b.dkmod"));
    for f in [&a, &b] {
        let o = patchkit(
            &root,
            &src,
            &["dkmod", "export", "em/demo", "-o", f.to_str().unwrap()],
        );
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }
    assert_eq!(std::fs::read(&a).unwrap(), std::fs::read(&b).unwrap());

    std::fs::create_dir_all(&dest).unwrap();
    let o = patchkit(&root, &dest, &["dkmod", "import", a.to_str().unwrap()]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let want: Vec<_> = tree(&demo)
        .into_iter()
        .filter_map(|(p, d)| {
            let rel = p.strip_prefix(&demo).unwrap().to_path_buf();
            let skip = rel.starts_with("build") || rel.ends_with(".DS_Store");
            (!skip).then_some((rel, d))
        })
        .collect();
    let got: Vec<_> = tree(&dest.join("demo"))
        .into_iter()
        .map(|(p, d)| (p.strip_prefix(dest.join("demo")).unwrap().to_path_buf(), d))
        .collect();
    assert_eq!(got, want);
}

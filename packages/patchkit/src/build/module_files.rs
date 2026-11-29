//! The files of a module folder as the generators read them: from a directory (the native build) or from memory (the files of a `.dkmod`, in
//! the browser and the desktop app, where there is no folder). One reader for both, so the generated text is the same.

use std::collections::BTreeMap;
use std::path::Path;

pub trait ModuleFiles {
    /// The bytes of the file at `rel` (a `/` path from the module's folder); `None` when there is none.
    fn read(&self, rel: &str) -> Option<Vec<u8>>;
    /// The names of the files directly in the folder `dir` (not the folders), sorted.
    fn names(&self, dir: &str) -> Vec<String>;
    /// How an error names the file at `rel`.
    fn describe(&self, rel: &str) -> String;
}

/// A module folder on disk.
pub struct DirFiles<'a>(pub &'a Path);

impl ModuleFiles for DirFiles<'_> {
    fn read(&self, rel: &str) -> Option<Vec<u8>> {
        std::fs::read(self.0.join(rel)).ok()
    }

    fn names(&self, dir: &str) -> Vec<String> {
        let mut out: Vec<String> = std::fs::read_dir(self.0.join(dir))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().is_file())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        out.sort();
        out
    }

    fn describe(&self, rel: &str) -> String {
        self.0.join(rel).display().to_string()
    }
}

/// The files of a package, by path.
pub struct MapFiles<'a>(pub &'a BTreeMap<String, Vec<u8>>);

impl ModuleFiles for MapFiles<'_> {
    fn read(&self, rel: &str) -> Option<Vec<u8>> {
        self.0.get(rel).cloned()
    }

    fn names(&self, dir: &str) -> Vec<String> {
        let prefix = format!("{}/", dir.trim_end_matches('/'));
        self.0
            .keys()
            .filter_map(|p| p.strip_prefix(&prefix))
            .filter(|rest| !rest.contains('/'))
            .map(str::to_owned)
            .collect()
    }

    fn describe(&self, rel: &str) -> String {
        rel.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_map_lists_the_files_directly_in_a_folder() {
        let files: BTreeMap<String, Vec<u8>> = [
            ("workbench/a.proto", "x"),
            ("workbench/gen/a_pb.js", "y"),
            ("workbench.toml", "z"),
        ]
        .into_iter()
        .map(|(p, d)| (p.to_owned(), d.as_bytes().to_vec()))
        .collect();
        let m = MapFiles(&files);
        assert_eq!(m.names("workbench"), ["a.proto"]);
        assert_eq!(m.read("workbench.toml"), Some(b"z".to_vec()));
        assert_eq!(m.read("nothing"), None);
    }
}

//! `package.toml`: the manifest at the top of a `.dkmod`.
//!
//! ```toml
//! id = "em/demo"
//! version = "0.1.0"
//! author = "em"
//! type = "machine"
//!
//! [files]
//! "module.toml" = "<sha256>"
//!
//! [page]
//! sha256 = "<sha256 of page/index.js>"
//! ```

use crate::error::*;
use serde::Deserialize;
use std::collections::BTreeMap;

/// The manifest's entry name.
pub const PACKAGE: &str = "package.toml";
/// The prebuilt page bundle's entry name.
pub const PAGE: &str = "page/index.js";

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct PackageManifest {
    pub id: String,
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default, rename = "type")]
    pub kind: String,
    /// Path to the sha256 (hex) of its bytes, the page entry included.
    #[serde(default)]
    pub files: BTreeMap<String, String>,
    page: Option<PageEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
struct PageEntry {
    sha256: String,
}

fn plain(what: &str, s: &str) -> Result<()> {
    if s.chars().any(|c| c == '"' || c == '\\' || c.is_control()) {
        return Err(err!(
            "{what} {s:?}: a quote, a backslash or a control character"
        ));
    }
    Ok(())
}

impl PackageManifest {
    /// The manifest of a module and its files (path to sha256); `page` is the page bundle's sha256.
    pub fn new(
        id: &str,
        version: &str,
        author: &str,
        kind: &str,
        files: BTreeMap<String, String>,
        page: Option<String>,
    ) -> Result<Self> {
        for (what, s) in [
            ("id", id),
            ("version", version),
            ("author", author),
            ("type", kind),
        ] {
            plain(what, s)?;
        }
        for name in files.keys() {
            plain("file name", name)?;
        }
        Ok(Self {
            id: id.into(),
            version: version.into(),
            author: author.into(),
            kind: kind.into(),
            files,
            page: page.map(|sha256| PageEntry { sha256 }),
        })
    }

    pub fn parse(text: &str) -> Result<Self> {
        Ok(toml::from_str(text)?)
    }

    /// The sha256 of `page/index.js` when the package carries a page.
    pub fn page_sha256(&self) -> Option<&str> {
        self.page.as_ref().map(|p| p.sha256.as_str())
    }

    /// The text of `package.toml`: one line per file in path order, so equal trees give equal bytes.
    pub fn text(&self) -> String {
        let mut s = format!(
            "id = \"{}\"\nversion = \"{}\"\nauthor = \"{}\"\ntype = \"{}\"\n\n[files]\n",
            self.id, self.version, self.author, self.kind
        );
        for (path, sha) in &self.files {
            s.push_str(&format!("\"{path}\" = \"{sha}\"\n"));
        }
        if let Some(p) = &self.page {
            s.push_str(&format!("\n[page]\nsha256 = \"{}\"\n", p.sha256));
        }
        s
    }
}

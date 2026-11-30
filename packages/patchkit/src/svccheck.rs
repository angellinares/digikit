//! `patchkit service-check DIR... [--sdk sdk/sdk.toml]`: the structure check of a service crate (`module:check service/NAME`).
//!
//! A service is a crate `services/NAME` with one layout (docs/plans/runtime-and-services.md 5.12, R12-1). The check reads the sources and
//! `sdk.toml`; it builds nothing and runs nothing. It reports every problem, one line each, and the exit status is 1 when there is one.
//!
//! - **Layout.** `Cargo.toml` (package `dkrt-svc-NAME`), `src/lib.rs`, `src/records.rs`, `src/slots.rs` (required when `dks/module.toml` declares a `[[fill]]`, declared as `pub mod slots;` when present) and `tests/` with at least one `.rs` file. A folder
//!   `src/dsp/` has a `mod.rs`. `lib.rs` declares `pub mod records` (and `pub mod slots` when the file exists)
//!   (and `pub mod dsp` with the folder). A service whose manifest gives it no record kind needs no `records.rs` and no `slots.rs`.
//!   Other modules in `src/` are the service's own.
//! - **The service file.** `dks/` holds `module.toml` (id `core/services/NAME`, `role = "service"`, `service = "NAME"`), `Cargo.toml`, `src/lib.rs` (the
//!   `service!(...)` call and nothing else) and, when needed, `src/hooks.rs` (every hook as assembler; required when the module has `[[hook]]` entries) and
//!   `src/fw.rs` (firmware calls). It is required when the service has a `[[service]]` row (the service is a file), and checked whenever it exists.
//!   The `[[hook]]` entries of `dks/module.toml` equal the hooks of the `service!` call, per device (an entry with `devices` or a capability filter `when = { sample_pool = "ddr" }`, and a call entry `(name, entry, sample_pool = "ddr")`); so do the `[[patch]]`
//!   entries and its `patches` list (`(name, length, function)` with the same optional filter). A hook that is not `optional` has a site on every committed port of the devices it is for
//!   (`hook_site_problems`); an `optional` hook (`(name, entry, optional)` in the call) installs exactly where the port declares its site.
//!   The exports of the file are the `provided = true` imports of the service in `sdk.toml`: `service!` takes `exports = gen_exports::exports()` (the file `patchkit gen`
//!   writes) for SDK services. A service outside the SDK declares its export names in `dks/module.toml` and in the literal `exports` list.
//!   Either can add a resident query with the reserved export name in the manifest and a typed `query` entry in `service!`.
//!   Assembler (`asm!`, `global_asm!`, `naked`) is only in `dks/src/hooks.rs`, and firmware names (`cf.` hook and anchor names, `dkfw`) only under `dks/`.
//! - **Fills equal the slots.** A `[[fill]]` of `dks/module.toml` names a `[[slot]]` of an image adapter (`runtime/platform/**/module.toml`). When the
//!   slot must exist (a typo is an error). When the slot exists only on some devices (`devices` in its `[[slot]]`), the fill names `devices` too and only devices the slot has.
//! - **One entry.** The crate exports at most one entry symbol, `dk_module`: the entry that carries the service's `ProviderRow` (interface B); a second export of any other name is a second row
//!   symbol. The state a device test reads by name (`DKRT_FXP`, `DKRT_FXS`: a `static` named `DKRT_*`) is state, not an entry, and is allowed.
//! - **Declarations equal the manifest.** The manifest of a service is its `[[service]]` row in `sdk.toml` and its
//!   `[records.kinds]` entries (`service = "NAME"`). The `service!(Owner, "NAME", KINDS, parts = [...])` call of `dks/src/lib.rs` takes its kinds from `KINDS_NAME`, the list `patchkit gen`
//!   writes from those entries (`&[]` for a service without kinds); any other expression is a problem.

use crate::error::*;
use regex_lite::Regex;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// The exported entry of a service.
pub const ENTRY: &str = "dk_module";

/// The `.rs` files under `at` with `//` comments blanked (line structure kept), as (path relative to `base`, text).
fn walk(base: &Path, at: &Path, out: &mut Vec<(String, String)>) {
    let Ok(rd) = std::fs::read_dir(at) else {
        return;
    };
    let mut paths: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        if p.is_dir() {
            walk(base, &p, out);
        } else if p.extension().is_some_and(|e| e == "rs") {
            let text = std::fs::read_to_string(&p).unwrap_or_default();
            let rel = p
                .strip_prefix(base)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, blank_comments(&text)));
        }
    }
}

/// The sources of the neutral crate (`src/`).
fn sources(dir: &Path) -> Vec<(String, String)> {
    let mut out = vec![];
    walk(dir, &dir.join("src"), &mut out);
    out
}

/// The sources of the service file crate (`dks/src/`), paths relative to `dks/`.
fn dks_sources(dir: &Path) -> Vec<(String, String)> {
    let mut out = vec![];
    walk(&dir.join("dks"), &dir.join("dks/src"), &mut out);
    out
}

/// The text with `//` comments and `#[cfg(test)]` items (a block or a line) removed.
fn blank_comments(text: &str) -> String {
    let plain = text
        .lines()
        .map(|l| match l.find("//") {
            Some(i) => l[..i].to_string(),
            None => l.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n");
    let mut out = String::new();
    let mut rest = plain.as_str();
    while let Some(at) = rest.find("#[cfg(test)]") {
        out.push_str(&rest[..at]);
        let after = &rest[at + "#[cfg(test)]".len()..];
        // the gated item ends at its `;` or at the `}` that closes its first `{`
        let (semi, open) = (after.find(';'), after.find('{'));
        let end = match (semi, open) {
            (Some(s), Some(o)) if s < o => s + 1,
            (Some(s), None) => s + 1,
            (_, Some(o)) => {
                let mut depth = 0usize;
                let mut end = after.len();
                for (i, c) in after[o..].char_indices() {
                    match c {
                        '{' => depth += 1,
                        '}' => {
                            depth -= 1;
                            if depth == 0 {
                                end = o + i + 1;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                end
            }
            (None, None) => after.len(),
        };
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// The names of the symbols a source exports: the item after `#[no_mangle]`, `#[unsafe(no_mangle)]` or `#[export_name = ".."]`.
fn exports(text: &str) -> Vec<String> {
    let attr = Regex::new(
        r#"#\[\s*(?:unsafe\s*\(\s*)?(?:no_mangle|export_name\s*=\s*"([^"]*)")\s*\)?\s*\]"#,
    )
    .unwrap();
    let item = Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:extern\s+\S+\s+)?(?:fn|static(?:\s+mut)?|const)\s+([A-Za-z_]\w*)").unwrap();
    let mut out = vec![];
    for m in attr.captures_iter(text) {
        if let Some(n) = m.get(1) {
            out.push(n.as_str().to_string());
            continue;
        }
        let rest = &text[m.get(0).unwrap().end()..];
        // other attributes may sit between the attribute and the item
        let rest = rest.trim_start();
        let mut rest = rest;
        while rest.starts_with("#[") {
            match rest.find(']') {
                Some(i) => rest = rest[i + 1..].trim_start(),
                None => break,
            }
        }
        if let Some(c) = item.captures(rest.lines().next().unwrap_or("")) {
            out.push(c[1].to_string());
        } else {
            out.push("(unnamed)".to_string());
        }
    }
    out
}

/// The kinds a service file declares: its `service!(Owner, "name", KINDS, parts = [...])` takes them from the `KINDS_<NAME>` list that `patchkit gen` writes from the
/// manifest (`&[]` for none), so they are the manifest's by construction; any other expression is a problem. `None` when the call has no `parts = [...]` list.
fn provider_kinds(
    dks_lib: &str,
    name: &str,
    manifest: &BTreeSet<String>,
) -> Option<(BTreeSet<String>, Vec<String>)> {
    // line comments between the arguments are not part of the kinds expression
    let dks_lib = Regex::new(r"//[^\n]*").unwrap().replace_all(dks_lib, "");
    let call =
        Regex::new(r#"service!\s*\(\s*[A-Za-z_]\w*\s*,\s*"[^"]*"\s*,\s*([^,]*?)\s*,\s*parts\s*="#)
            .unwrap();
    let kinds = call.captures(&dks_lib)?[1].to_string();
    let list = format!("&KINDS_{}", name.to_uppercase());
    let own = kinds
        .strip_prefix('&')
        .is_some_and(|k| k.rsplit("::").next() == Some(&list[1..]));
    Some(if kinds == "&[]" {
        (BTreeSet::new(), vec![])
    } else if own {
        (manifest.clone(), vec![])
    } else {
        (
            BTreeSet::new(),
            vec![format!(
                "dks/src/lib.rs: the kinds argument of service! is `{kinds}`: a provider takes `{list}`, the list `patchkit gen` writes from the manifest"
            )],
        )
    })
}

/// The record kinds the manifest gives to service `name`, and whether it has a `[[service]]` row (a service file, `.dks`) in this crate.
fn manifest(sdk: &Path, name: &str) -> Result<(BTreeSet<String>, bool)> {
    let text = std::fs::read_to_string(sdk).map_err(|e| err!("{}: {e}", sdk.display()))?;
    let v: toml::Table = text.parse().map_err(|e| err!("{}: {e}", sdk.display()))?;
    let row = v
        .get("service")
        .and_then(|s| s.as_array())
        .into_iter()
        .flatten()
        .filter_map(|r| r.as_table())
        .any(|r| r.get("name").and_then(|n| n.as_str()) == Some(name));
    let kinds = v
        .get("records")
        .and_then(|r| r.get("kinds"))
        .and_then(|k| k.as_table())
        .into_iter()
        .flatten()
        .filter(|(_, k)| k.get("service").and_then(|s| s.as_str()) == Some(name))
        .map(|(n, _)| n.clone())
        .collect();
    Ok((kinds, row))
}

/// The names of the `provided = true` imports of service `name` in `sdk` (test-only ones too): the exports of its file (`patchkit gen` writes them to `dks/src/gen_exports.rs`).
fn provided_imports(sdk: &Path, name: &str) -> Result<Vec<String>> {
    let text = std::fs::read_to_string(sdk).map_err(|e| err!("{}: {e}", sdk.display()))?;
    let v: toml::Table = text.parse().map_err(|e| err!("{}: {e}", sdk.display()))?;
    Ok(v.get("import")
        .and_then(|s| s.as_array())
        .into_iter()
        .flatten()
        .filter_map(|r| r.as_table())
        .filter(|r| {
            r.get("service").and_then(|n| n.as_str()) == Some(name)
                && r.get("provided").and_then(|p| p.as_bool()) == Some(true)
        })
        .filter_map(|r| r.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .collect())
}

/// Rust tokenization drops comments before the service declaration is inspected.
fn local_exports_in_rust(src: &str) -> Result<Vec<String>> {
    use proc_macro2::{Delimiter, TokenStream, TokenTree};
    let tokens: TokenStream = src
        .parse()
        .map_err(|e| err!("cannot tokenize dks/src/lib.rs: {e}"))?;
    let mut tokens = tokens.into_iter().peekable();
    while let Some(token) = tokens.next() {
        if !matches!(token, TokenTree::Ident(id) if id == "service")
            || !matches!(tokens.peek(), Some(TokenTree::Punct(p)) if p.as_char() == '!')
        {
            continue;
        }
        tokens.next();
        if let Some(TokenTree::Group(body)) = tokens
            .next()
            .filter(|t| matches!(t, TokenTree::Group(g) if g.delimiter() == Delimiter::Parenthesis))
        {
            return Ok(service_list(&format!("service!{body}"), "exports")
                .unwrap_or_default()
                .into_iter()
                .map(|(name, _)| name)
                .collect());
        }
    }
    Ok(vec![])
}

/// The filter of one entry of a `service!` list: `optional` (a hook that installs where the port declares its site) or a capability, `sample_pool = "ddr"`; `None` for no filter.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Filter {
    Optional,
    Capability(String, String),
}

/// The entries of the list `key` (`hooks`, `fills` or `patches`) of the `service!` call in `dks/src/lib.rs`: (first string, filter).
fn service_list(lib: &str, key: &str) -> Option<Vec<(String, Option<Filter>)>> {
    // a call repeated behind `#[cfg(...)]` attributes (one per build feature) lists its own entries: the entries of all calls are the service's
    let calls: Vec<_> = lib.match_indices("service!(").map(|(at, _)| at).collect();
    let lists: Vec<_> = calls
        .iter()
        .filter_map(|&at| service_list_in(&lib[at..], key))
        .collect();
    (!lists.is_empty()).then(|| lists.into_iter().flatten().collect())
}

/// The entries of the list `key` of the `service!` call that `body` starts with.
fn service_list_in(body: &str, key: &str) -> Option<Vec<(String, Option<Filter>)>> {
    let open = Regex::new(&format!(r"\b{key}\s*=\s*\["))
        .unwrap()
        .find(body)?
        .end()
        - 1;
    let mut depth = 0usize;
    let mut end = body.len();
    for (i, c) in body[open..].char_indices() {
        match c {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    end = open + i;
                    break;
                }
            }
            _ => {}
        }
    }
    // a patch entry has its length (1, 2 or 4) between the name and the function: `("name", 4, S::f)`
    let entry = Regex::new(
        r#"\(\s*"([^"]+)"\s*,\s*(?:[124]\s*,\s*)?[A-Za-z_]\w*(?:\s*::\s*\w+)*\s*(?:,\s*([A-Za-z0-9_]+)\s*(?:=\s*"([^"]*)"\s*)?)?\)"#,
    )
    .unwrap();
    Some(
        entry
            .captures_iter(&body[open + 1..end])
            .map(|c| {
                let filter = c.get(2).map(|k| match c.get(3) {
                    Some(w) => Filter::Capability(k.as_str().to_string(), w.as_str().to_string()),
                    None if k.as_str() == "optional" => Filter::Optional,
                    // a bare word that is no filter keeps its name, which the capability resolution refuses
                    None => Filter::Capability(k.as_str().to_string(), String::new()),
                });
                (c[1].to_string(), filter)
            })
            .collect(),
    )
}

/// Does `text` (the lib.rs of `dks/src`, comments blanked) hold the `service!` call and nothing else? Attributes, `use` and `mod` lines are allowed. A call may be repeated behind
/// `#[cfg(...)]` attributes (one per build feature): the calls after the first are dropped before the check.
fn only_service_call(text: &str) -> bool {
    let mut text = text.to_string();
    while let Some(first) = text.find("service!(") {
        let from = first + "service!(".len();
        let Some(rel) = text[from..].find("service!(") else {
            break;
        };
        let at = from + rel;
        let mut depth = 0usize;
        let mut end = None;
        for (i, c) in text[at..].char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(at + i + 1);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(end) = end else {
            return false;
        };
        let start = text[..at]
            .trim_end_matches(|c: char| c.is_alphanumeric() || c == '_' || c == ':')
            .len();
        let end = end + text[end..].len() - text[end..].trim_start().trim_start_matches(';').len();
        text.replace_range(start..end, "");
    }
    one_service_call(&text)
}

fn one_service_call(text: &str) -> bool {
    let Some(at) = text.find("service!(") else {
        return false;
    };
    let mut depth = 0usize;
    let mut end = None;
    for (i, c) in text[at..].char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(at + i + 1);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(end) = end else {
        return false;
    };
    let head = &text[..at];
    let tail = text[end..].trim_start().trim_start_matches(';');
    // the path before `service!` (dkrt_svc_rt::) is part of the call
    let head = head.trim_end_matches(|c: char| c.is_alphanumeric() || c == '_' || c == ':');
    let allowed =
        Regex::new(r"^\s*(?:#!?\[[^\]]*\]|(?:pub\s+)?use\s+[^;]*;|(?:pub\s+)?mod\s+\w+\s*;)\s*$")
            .unwrap();
    // `use`, `mod` and attributes: split at `;` and `]` boundaries into statements
    let mut stmts: Vec<String> = vec![];
    let mut cur = String::new();
    for c in head.chars().chain(['\n']).chain(tail.chars()) {
        cur.push(c);
        if c == ';' || c == ']' {
            stmts.push(std::mem::take(&mut cur));
        }
    }
    if !cur.trim().is_empty() {
        stmts.push(cur);
    }
    stmts.iter().all(|s| allowed.is_match(s))
}

/// The device a `[[hook]]` entry or a `service!` entry is for; an entry for no device named is for all.
fn hook_set(entries: &[(String, Vec<String>)], device: &str) -> BTreeSet<String> {
    entries
        .iter()
        .filter(|(_, d)| d.is_empty() || d.iter().any(|x| x == device))
        .map(|(n, _)| n.clone())
        .collect()
}

/// The problems of the service file crate `dks/` (when it exists or the service is a file) and of the neutral crate's sources against the file rules.
fn check_dks(
    dir: &Path,
    needs_dks: bool,
    provided: &[String],
    local_service: bool,
    neutral: &[(String, String)],
) -> Vec<String> {
    let mut out = vec![];
    let asm = Regex::new(
        r"\b(?:global_asm|asm|naked_asm)\s*!|#\[\s*naked\s*\]|#\[\s*unsafe\s*\(\s*naked\s*\)\s*\]",
    )
    .unwrap();
    let fw = Regex::new(r#""cf\.[a-z0-9_]+(?:\.[a-z0-9_]+)+"|\bdkfw\b"#).unwrap();
    for (path, text) in neutral {
        if asm.is_match(text) {
            out.push(format!(
                "{path}: assembler is only in dks/src/hooks.rs (the neutral crate has none)"
            ));
        }
        if let Some(m) = fw.find(text) {
            out.push(format!("{path}: names firmware (`{}`): firmware names (cf.* hooks and anchors, dkfw) belong under dks/", m.as_str()));
        }
    }
    let dks = dir.join("dks");
    if !dks.is_dir() {
        if needs_dks {
            out.push("dks/ is missing: a service file has dks/module.toml, dks/Cargo.toml and dks/src/lib.rs".into());
        }
        return out;
    }
    for f in ["module.toml", "Cargo.toml", "src/lib.rs"] {
        if !dks.join(f).is_file() {
            out.push(format!("dks/{f} is missing"));
        }
    }
    let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let manifest: Option<toml::Table> = std::fs::read_to_string(dks.join("module.toml"))
        .ok()
        .and_then(|t| t.parse().ok());
    let mut hooks: Vec<(String, Vec<String>)> = vec![];
    let mut fills: Vec<(String, Vec<String>)> = vec![];
    let mut patches: Vec<(String, Vec<String>)> = vec![];
    let mut local_exports = vec![];
    let mut has_query = false;
    let mut optional_hooks: BTreeSet<String> = BTreeSet::new();
    let problems = std::cell::RefCell::new(Vec::<String>::new());
    if let Some(m) = &manifest {
        let list = |table: &str, key: &str| -> Vec<(String, Vec<String>)> {
            m.get(table)
                .and_then(|h| h.as_array())
                .into_iter()
                .flatten()
                .filter_map(|h| h.as_table())
                .map(|t| {
                    let n = t
                        .get(key)
                        .and_then(|n| n.as_str())
                        .unwrap_or("")
                        .to_string();
                    let d = manifest_devices(
                        &format!("[[{table}]] `{n}`"),
                        t,
                        &mut problems.borrow_mut(),
                    );
                    (n, d)
                })
                .collect()
        };
        // a DSP fill (`space = "dsp"`) is dispatch code in `dks/dsp/*.s`, not a Rust function of the `service!` call: it has its own rules below
        let is_dsp = |t: &toml::Table| t.get("space").and_then(|s| s.as_str()) == Some("dsp");
        let dsp_fills: Vec<String> = m
            .get("fill")
            .and_then(|h| h.as_array())
            .into_iter()
            .flatten()
            .filter_map(|h| h.as_table())
            .filter(|t| is_dsp(t))
            .map(|t| {
                t.get("slot")
                    .and_then(|n| n.as_str())
                    .unwrap_or("")
                    .to_string()
            })
            .collect();
        let dsp_names = crate::sdkgen::dsp_slot_names();
        for s in &dsp_fills {
            if !dsp_names.contains(s) {
                out.push(format!(
                    "dks/module.toml: [[fill]] `{s}` has space \"dsp\", but `[dsp.slots]` of sdk/sdk.toml has no such slot ({})",
                    dsp_names.join(", ")
                ));
            }
        }
        if !dsp_fills.is_empty() {
            let has_asm = std::fs::read_dir(dks.join("dsp"))
                .map(|d| {
                    d.flatten()
                        .any(|e| e.path().extension().is_some_and(|x| x == "s"))
                })
                .unwrap_or(false);
            if !has_asm {
                out.push("dks/module.toml has DSP [[fill]] entries but dks/dsp/ holds no .s file (the dispatch code of the service)".into());
            }
            // every import of the DSP code must be in the import table of core/dyndsp for its device (the loader resolves a DSP import against that table only)
            let ext = Regex::new(r"(?m)^\s*\.EXTERN\s+([A-Za-z_][A-Za-z0-9_]*)\s*;").unwrap();
            let imp = Regex::new(r"(?m)^\s*DSP_IMPORT\s+([A-Za-z_][A-Za-z0-9_]*)\s*$").unwrap();
            for e in std::fs::read_dir(dks.join("dsp"))
                .into_iter()
                .flatten()
                .flatten()
            {
                let path = e.path();
                let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                let file = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if path.extension().is_none_or(|x| x != "s") {
                    continue;
                }
                let Some(dev) = stem
                    .rsplit('-')
                    .next()
                    .filter(|d| crate::devdata::by_short(d).is_some())
                else {
                    out.push(format!("dks/dsp/{file}: the name must end in -<device> (dt2 or dn2): a DSP object is for one device"));
                    continue;
                };
                // the table of the repository around the service folder
                let rel = format!("runtime/platform/dyndsp/src/cf/dyndsp-{dev}.s");
                let table = dir.ancestors().map(|a| a.join(&rel)).find(|p| p.is_file());
                let Some(table_text) = table.and_then(|p| std::fs::read_to_string(p).ok()) else {
                    out.push(format!(
                        "dks/dsp/{file}: core/dyndsp has no import table for {dev}"
                    ));
                    continue;
                };
                let known: std::collections::BTreeSet<&str> = imp
                    .captures_iter(&table_text)
                    .map(|c| c.get(1).unwrap().as_str())
                    .collect();
                let text = std::fs::read_to_string(&path).unwrap_or_default();
                for c in ext.captures_iter(&text) {
                    let n = c.get(1).unwrap().as_str();
                    if !known.contains(n) {
                        out.push(format!("dks/dsp/{file}: `.EXTERN {n}` is not a DSP_IMPORT of core/dyndsp (dyndsp-{dev}.s): the loader cannot resolve it"));
                    }
                }
            }
            let sharc_object = m
                .get("object")
                .and_then(|o| o.as_array())
                .into_iter()
                .flatten()
                .filter_map(|o| o.as_table())
                .any(|o| o.get("place").and_then(|p| p.as_str()) == Some("dsp.l2"));
            if !sharc_object {
                out.push("dks/module.toml has DSP [[fill]] entries but no [[object]] with place = \"dsp.l2\"".into());
            }
        }
        fills = list("fill", "slot");
        patches = list("patch", "name");
        if !dsp_fills.is_empty() {
            fills.retain(|(n, _)| !dsp_fills.contains(n));
        }
        let query_name = dkrt_sdk::RESIDENT_QUERY_ENTRY;
        let exports = list("export", "name");
        has_query = exports.iter().any(|(name, _)| name == query_name);
        if local_service {
            match std::fs::read_to_string(dks.join("module.toml"))
                .ok()
                .and_then(|text| toml::from_str::<crate::module::Manifest>(&text).ok())
                .map(|m| m.provided_service())
            {
                Some(Ok(Some(service))) => {
                    local_exports = service
                        .exports
                        .into_iter()
                        .filter(|name| name != query_name)
                        .collect();
                }
                Some(Err(e)) => out.push(format!("dks/module.toml: {e}")),
                _ => out.push("dks/module.toml does not declare a service".into()),
            }
        } else if exports.iter().any(|(name, _)| name != query_name) {
            out.push("dks/module.toml: SDK service exports are the `provided = true` imports of its service in sdk/sdk.toml, plus the optional resident query".into());
        }
        if exports
            .iter()
            .filter(|(name, _)| name == query_name)
            .count()
            > 1
        {
            out.push(format!("dks/module.toml: repeated [[export]] {query_name}"));
        }
        let module = m.get("module").and_then(|t| t.as_table());
        let get = |k: &str| module.and_then(|t| t.get(k)).and_then(|v| v.as_str());
        let want = format!("core/services/{name}");
        if get("id") != Some(want.as_str()) {
            out.push(format!(
                "dks/module.toml: the id is `{}`, the layout wants `{want}`",
                get("id").unwrap_or("")
            ));
        }
        if get("role") != Some("service") {
            out.push("dks/module.toml: `role` is not \"service\"".into());
        }
        for h in m
            .get("hook")
            .and_then(|h| h.as_array())
            .into_iter()
            .flatten()
        {
            let Some(t) = h.as_table() else { continue };
            let n = t
                .get("name")
                .and_then(|n| n.as_str())
                .unwrap_or("")
                .to_string();
            let d = manifest_devices(&format!("[[hook]] `{n}`"), t, &mut problems.borrow_mut());
            if t.get("optional").and_then(|o| o.as_bool()) == Some(true) {
                optional_hooks.insert(n.clone());
            }
            hooks.push((n, d));
        }
    } else if dks.join("module.toml").is_file() {
        out.push("dks/module.toml does not parse".into());
    }
    let srcs = dks_sources(dir);
    let get = |rel: &str| srcs.iter().find(|(p, _)| p == rel).map(|(_, t)| t.as_str());
    if !hooks.is_empty() && get("src/hooks.rs").is_none() {
        out.push("dks/module.toml has [[hook]] entries but dks/src/hooks.rs is missing (every hook is assembler in that file)".into());
    }
    for (path, text) in &srcs {
        if path != "src/hooks.rs" && asm.is_match(text) {
            out.push(format!("dks/{path}: assembler is only in dks/src/hooks.rs"));
        }
    }
    if let Some(lib) = get("src/lib.rs") {
        if !only_service_call(lib) {
            out.push("dks/src/lib.rs is not the `service!(...)` call alone (attributes, `use` and `mod` lines are allowed)".into());
        }
        // `parts = [...]`: the resident query is the `Query` part, not a `query =` entry, and what `setup =` did is the owner's `start`
        let parts = Regex::new(r"\bparts\s*=\s*\[([^\]]*)\]")
            .unwrap()
            .captures(lib)
            .map(|c| c[1].to_string());
        let named_query = Regex::new(r"\bquery\s*=").unwrap().is_match(lib);
        if parts.is_some() && (named_query || Regex::new(r"\bsetup\s*=").unwrap().is_match(lib)) {
            out.push("dks/src/lib.rs: service! with `parts = [...]` takes no `query =` (the Query part) and no `setup =` (the owner's `start`)".into());
        }
        let query = parts.as_ref().and_then(|list| {
            list.split(',')
                .any(|p| p.trim() == "Query")
                .then_some(dkrt_sdk::RESIDENT_QUERY_ENTRY)
        });
        if query != has_query.then_some(dkrt_sdk::RESIDENT_QUERY_ENTRY) {
            out.push("dks/src/lib.rs: service! query must match the dk_service_query_v1 export in dks/module.toml".into());
        }
        let literal = Regex::new(r"\bexports\s*=\s*\[").unwrap().is_match(lib);
        let generated = Regex::new(r"\bexports\s*=\s*gen_exports::exports\(\)")
            .unwrap()
            .is_match(lib);
        if local_service {
            let src = std::fs::read_to_string(dks.join("src/lib.rs")).unwrap_or_default();
            let mut declared = match local_exports_in_rust(&src) {
                Ok(names) => names,
                Err(e) => {
                    out.push(e.0);
                    vec![]
                }
            };
            declared.sort();
            local_exports.sort();
            if declared != local_exports {
                out.push(
                    "dks/src/lib.rs: service! exports must match the names in dks/module.toml"
                        .into(),
                );
            }
        } else if literal {
            out.push("dks/src/lib.rs: service! has a literal `exports = [...]` list: write `exports = gen_exports::exports()` (the list `patchkit gen` writes from the `provided` imports of sdk/sdk.toml)".into());
        } else if !provided.is_empty() && !generated {
            out.push(format!("dks/src/lib.rs: the service has {} `provided` imports in sdk/sdk.toml, so service! needs `exports = gen_exports::exports()`", provided.len()));
        } else if provided.is_empty() && generated {
            out.push("dks/src/lib.rs: `exports = gen_exports::exports()` but the service has no `provided` import in sdk/sdk.toml".into());
        }
        match get("src/gen_exports.rs") {
            None if !provided.is_empty() => {
                out.push("dks/src/gen_exports.rs is missing: run `patchkit gen`".into())
            }
            Some(g) => {
                let named: Vec<String> = Regex::new(r#"name_hash\("(\w+)"\)"#)
                    .unwrap()
                    .captures_iter(g)
                    .map(|c| c[1].to_string())
                    .collect();
                if named != provided {
                    out.push("dks/src/gen_exports.rs does not list the `provided` imports of sdk/sdk.toml in order: run `patchkit gen`".into());
                }
            }
            None => {}
        }
        let mut called_optional: BTreeSet<String> = BTreeSet::new();
        let mut called = |key: &str| -> Vec<(String, Vec<String>)> {
            service_list(lib, key)
                .unwrap_or_default()
                .into_iter()
                .map(|(n, f)| {
                    let devices = match f {
                        None => vec![],
                        Some(Filter::Optional) => {
                            called_optional.insert(n.clone());
                            vec![]
                        }
                        Some(Filter::Capability(k, w)) => crate::devdata::devices_with(&k, &w)
                            .unwrap_or_else(|e| {
                                problems
                                    .borrow_mut()
                                    .push(format!("dks/src/lib.rs: service! entry `{n}`: {e}"));
                                vec![]
                            }),
                    };
                    (n, devices)
                })
                .collect()
        };
        // (what the manifest calls it, the `service!` key, the manifest entries)
        for (what, noun, key, entries) in [
            ("[[hook]]", "hook", "hooks", &hooks),
            ("[[fill]]", "fill", "fills", &fills),
            ("[[patch]]", "patch", "patches", &patches),
        ] {
            let c = called(key);
            // a hook with no device named is declared plain: the loader drops it on a device whose manifest entry is for another, so it needs an entry on some device
            let plain = |n: &String| {
                matches!(key, "hooks" | "patches") && c.iter().any(|(x, d)| x == n && d.is_empty())
            };
            let anywhere: BTreeSet<String> = entries.iter().map(|(n, _)| n.clone()).collect();
            // the devices the lists name (a list that names none is compared on one runtime device: plain entries read the same on every device)
            let mut named: BTreeSet<String> = entries
                .iter()
                .chain(c.iter())
                .flat_map(|(_, d)| d.iter().cloned())
                .collect();
            if named.is_empty() {
                named.extend(runtime_devices().into_iter().take(1));
            }
            for (first, dev) in named.iter().map(String::as_str).enumerate() {
                let (m, c) = (hook_set(entries, dev), hook_set(&c, dev));
                for n in c.difference(&m) {
                    if plain(n) {
                        if !anywhere.contains(n) && first == 0 {
                            out.push(format!("dks/src/lib.rs: service! takes the {noun} `{n}`, but dks/module.toml has no {what} for it"));
                        }
                        continue;
                    }
                    out.push(format!("dks/src/lib.rs: service! takes the {noun} `{n}` on {dev}, but dks/module.toml has no {what} for it"));
                }
                for n in m.difference(&c) {
                    out.push(format!(
                        "dks/module.toml: {what} `{n}` on {dev} is not in the service! {noun} list"
                    ));
                }
            }
        }
        if called_optional != optional_hooks {
            out.push(format!(
                "dks/src/lib.rs and dks/module.toml disagree on the `optional` hooks (service!: {called_optional:?}, module.toml: {optional_hooks:?})"
            ));
        }
    }
    out.extend(problems.take());
    out
}

/// The short names of the devices the runtime runs on.
fn runtime_devices() -> Vec<String> {
    crate::devdata::all()
        .iter()
        .filter(|d| d.digikit_id.is_some())
        .map(|d| d.short.clone())
        .collect()
}

/// The devices of a `[[hook]]`, `[[fill]]` or `[[patch]]` table of a `dks/module.toml`: its `devices`, or those of its capability filter `when`; a refusal goes to `problems`.
fn manifest_devices(what: &str, t: &toml::Table, problems: &mut Vec<String>) -> Vec<String> {
    let when: Option<std::collections::BTreeMap<String, String>> =
        t.get("when").and_then(|w| w.as_table()).map(|w| {
            w.iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string()))
                .collect()
        });
    match crate::module::entry_devices(
        &format!("dks/module.toml: {what}"),
        &strings(t.get("devices")),
        &when,
    ) {
        Ok(d) => d,
        Err(e) => {
            problems.push(e.to_string());
            vec![]
        }
    }
}

/// The `devices` of every `[[slot]]` of the `module.toml` files under `at` (an image adapter's pointer slots), by slot name; an empty list is every device.
/// A slot name declared in two places for a common device (or for every device) is listed in `twice`; on disjoint devices the lists are joined.
fn adapter_slots(
    at: &Path,
    out: &mut std::collections::BTreeMap<String, Vec<String>>,
    twice: &mut Vec<String>,
) {
    let Ok(rd) = std::fs::read_dir(at) else {
        return;
    };
    let mut paths: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        if p.is_dir() {
            let skip = p
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| matches!(n, "target" | "build" | "dist" | "node_modules"));
            if !skip {
                adapter_slots(&p, out, twice);
            }
        } else if p.file_name().is_some_and(|n| n == "module.toml") {
            let Some(t) = std::fs::read_to_string(&p)
                .ok()
                .and_then(|t| t.parse::<toml::Table>().ok())
            else {
                continue;
            };
            for sl in t
                .get("slot")
                .and_then(|s| s.as_array())
                .into_iter()
                .flatten()
            {
                let Some(sl) = sl.as_table() else { continue };
                let Some(name) = sl.get("name").and_then(|n| n.as_str()) else {
                    continue;
                };
                let devices = strings(sl.get("devices"));
                match out.get_mut(name) {
                    None => {
                        out.insert(name.to_string(), devices);
                    }
                    // the same name on disjoint devices is one slot per device; an empty list is every device
                    Some(have)
                        if have.is_empty()
                            || devices.is_empty()
                            || devices.iter().any(|d| have.contains(d)) =>
                    {
                        twice.push(name.to_string());
                    }
                    Some(have) => have.extend(devices),
                }
            }
        }
    }
}

/// The strings of a TOML array (none for anything else).
fn strings(v: Option<&toml::Value>) -> Vec<String> {
    v.and_then(|d| d.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// The `[[fill]]` entries of `dks/module.toml` whose devices differ from the devices of the adapter slot they fill. A slot that exists on every device (no
/// `devices`) takes any fill; a slot limited to some devices takes only fills that name `devices`, all of them among the slot's.
fn fill_problems(dir: &Path, root: &Path) -> Vec<String> {
    let mut out = vec![];
    // an unparsable dks/module.toml is reported by `check_dks`
    let Some(m) = std::fs::read_to_string(dir.join("dks/module.toml"))
        .ok()
        .and_then(|t| t.parse::<toml::Table>().ok())
    else {
        return out;
    };
    // the fills cannot be compared without the platform folder: that is an error, not a skip
    let platform = root.join("runtime/platform");
    if m.get("fill").is_some() && !platform.is_dir() {
        out.push(format!(
            "the platform folder {} is missing: the [[fill]] entries of dks/module.toml cannot be checked",
            platform.display()
        ));
        return out;
    }
    let mut slots = std::collections::BTreeMap::new();
    let mut twice = vec![];
    adapter_slots(&platform, &mut slots, &mut twice);
    for name in twice {
        out.push(format!(
            "the slot `{name}` is declared twice ([[slot]] in the adapter module.toml files)"
        ));
    }
    for f in m
        .get("fill")
        .and_then(|f| f.as_array())
        .into_iter()
        .flatten()
    {
        let Some(t) = f.as_table() else { continue };
        let Some(name) = t.get("slot").and_then(|n| n.as_str()) else {
            continue;
        };
        let Some(have) = slots.get(name) else {
            out.push(format!(
                "dks/module.toml: [[fill]] `{name}` names a slot that no image adapter declares ([[slot]] in an adapter module.toml)"
            ));
            continue;
        };
        if have.is_empty() {
            continue;
        }
        let want = manifest_devices(&format!("[[fill]] `{name}`"), t, &mut out);
        if want.is_empty() {
            out.push(format!(
                "dks/module.toml: [[fill]] `{name}` has no `devices`, but the image adapter has the slot only on {}",
                have.join(", ")
            ));
        }
        for d in want.iter().filter(|d| !have.contains(d)) {
            out.push(format!(
                "dks/module.toml: [[fill]] `{name}` is for {d}, but the image adapter has the slot only on {}",
                have.join(", ")
            ));
        }
    }
    out
}

/// The shared rule (`port::hooks_missing_on_ports`) for the `[[hook]]` entries of `dks/module.toml` against the committed ports under `root/ports`. No ports folder is a problem when
/// a hook needs the check (a service that is not in the repository is checked with a `ports/` folder of its own, as `patchkit pack` requires).
fn hook_site_problems(dir: &Path, root: &Path) -> Vec<String> {
    let Some(m) = std::fs::read_to_string(dir.join("dks/module.toml"))
        .ok()
        .and_then(|t| t.parse::<toml::Table>().ok())
    else {
        return vec![];
    };
    // a refused filter is reported by `check_dks`
    let mut ignored = vec![];
    let hooks: Vec<(String, Vec<String>, bool)> = m
        .get("hook")
        .and_then(|h| h.as_array())
        .into_iter()
        .flatten()
        .filter_map(|h| h.as_table())
        .map(|t| {
            let name = t
                .get("name")
                .and_then(|n| n.as_str())
                .unwrap_or("")
                .to_string();
            let optional = t.get("optional").and_then(|o| o.as_bool()) == Some(true);
            (
                name.clone(),
                manifest_devices(&name, t, &mut ignored),
                optional,
            )
        })
        .collect();
    if hooks.iter().all(|h| h.2) {
        return vec![];
    }
    // a hook with no `devices` is for the devices of the module's `[targets]`
    let target_ids: Vec<String> = m
        .get("targets")
        .and_then(|t| t.as_table())
        .into_iter()
        .flat_map(|t| t.keys().cloned())
        .collect();
    let module_devices = crate::port::target_devices(target_ids.iter().map(String::as_str));
    let reg = match crate::port::Registry::from_dir(&root.join("ports")) {
        Ok(r) => r,
        Err(e) => {
            return vec![format!(
                "dks/module.toml: [[hook]] sites cannot be checked without the committed ports ({e}): `patchkit pack` refuses a service whose hooks it cannot check"
            )];
        }
    };
    crate::port::hooks_missing_on_ports(&hooks, &module_devices, &target_ids, &reg)
        .into_iter()
        .map(|l| format!("dks/module.toml: {l}"))
        .collect()
}

/// The row anchors of `ports/fw` that name the service `name` in `users` and another service too. A row anchor is a `[[data]]` entry found by the words of its row
/// (`rule.kind = "cf_words"`, not a code site): a service that writes such a row owns it, and two services that write one row would overwrite each other's words.
/// A missing folder gives no problem (the service folder is checked outside the repository in tests).
pub fn row_anchor_problems(name: &str, fw: &Path) -> Vec<String> {
    let me = format!("core/services/{name}");
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(fw) else {
        return out;
    };
    let mut files: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "toml"))
        .collect();
    files.sort();
    for f in files {
        let Some(t) = std::fs::read_to_string(&f)
            .ok()
            .and_then(|t| t.parse::<toml::Table>().ok())
        else {
            continue;
        };
        for d in t
            .get("data")
            .and_then(|d| d.as_array())
            .into_iter()
            .flatten()
        {
            let Some(d) = d.as_table() else { continue };
            let rule = d.get("rule").and_then(|r| r.as_table());
            let words = rule
                .and_then(|r| r.get("kind"))
                .and_then(|k| k.as_str())
                .is_some_and(|k| k == "cf_words")
                && rule.and_then(|r| r.get("as")).is_none();
            let services: Vec<String> = strings(d.get("users"))
                .into_iter()
                .filter(|u| u.starts_with(crate::fwgen::SERVICE_USER_PREFIX))
                .collect();
            if words && services.len() > 1 && services.contains(&me) {
                out.push(format!(
                    "{}: the row anchor `{}` has {} services in `users` ({}): one service writes a row",
                    f.file_name().and_then(|n| n.to_str()).unwrap_or("ports/fw"),
                    d.get("name").and_then(|n| n.as_str()).unwrap_or("?"),
                    services.len(),
                    services.join(", ")
                ));
            }
        }
    }
    out
}

/// Every problem of the service crate at `dir`; empty when it is as the layout says. The image slots are under `runtime/platform/` of the repository.
pub fn check(dir: &Path, sdk: &Path) -> Result<Vec<String>> {
    check_with_root(dir, sdk, &dir.join("../.."))
}

/// `check` with the repository root named (the fills of the service file are compared with the `[[slot]]` entries under `runtime/platform/`; the row anchors
/// are read from `ports/fw/`).
pub fn check_with_root(dir: &Path, sdk: &Path, root: &Path) -> Result<Vec<String>> {
    let name = dir
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| err!("{}: not a service folder", dir.display()))?
        .to_string();
    let mut out = vec![];
    let mut problem = |s: String| out.push(format!("{name}: {s}"));

    // layout
    let want_pkg = format!("dkrt-svc-{}", name.replace('_', "-"));
    match std::fs::read_to_string(dir.join("Cargo.toml")) {
        Err(_) => problem("Cargo.toml is missing".into()),
        Ok(t) => {
            let pkg = t
                .parse::<toml::Table>()
                .ok()
                .and_then(|t| t.get("package")?.get("name")?.as_str().map(str::to_string));
            if pkg.as_deref() != Some(&want_pkg) {
                problem(format!(
                    "Cargo.toml: the package is `{}`, the layout wants `{want_pkg}`",
                    pkg.unwrap_or_default()
                ));
            }
        }
    }
    // a service that fills slots has the slot tables (and their checks) in src/slots.rs; one without fills needs none
    let has_fills = std::fs::read_to_string(dir.join("dks/module.toml"))
        .ok()
        .and_then(|t| t.parse::<toml::Table>().ok())
        .and_then(|m| {
            m.get("fill")
                .and_then(|f| f.as_array().map(|a| !a.is_empty()))
        })
        .unwrap_or(false);
    // a service with no record kinds (the manifest gives it none) has no records.rs and no slot tables: its parts sit with the owner
    let kindless = manifest(sdk, &name)?.0.is_empty();
    let mut files = vec!["src/lib.rs"];
    if !kindless {
        files.push("src/records.rs");
        if has_fills {
            files.push("src/slots.rs");
        }
    }
    for f in files {
        if !dir.join(f).is_file() {
            problem(format!("{f} is missing"));
        }
    }
    let has_tests = std::fs::read_dir(dir.join("tests"))
        .map(|rd| {
            rd.flatten()
                .any(|e| e.path().extension().is_some_and(|x| x == "rs"))
        })
        .unwrap_or(false);
    if !has_tests {
        problem("tests/ has no .rs file".into());
    }
    let srcs = sources(dir);
    let get = |rel: &str| srcs.iter().find(|(p, _)| p == rel).map(|(_, t)| t.as_str());
    let dsp_dir = dir.join("src/dsp");
    if dsp_dir.is_dir() && !dsp_dir.join("mod.rs").is_file() {
        problem("src/dsp/ has no mod.rs".into());
    }
    if let Some(lib) = get("src/lib.rs") {
        let mut mods = vec![];
        if !kindless {
            mods.push("records");
        }
        if (has_fills && !kindless) || dir.join("src/slots.rs").is_file() {
            mods.push("slots");
        }
        if dsp_dir.is_dir() {
            mods.push("dsp");
        }
        for m in mods {
            if !Regex::new(&format!(r"\bpub\s+mod\s+{m}\s*;"))
                .unwrap()
                .is_match(lib)
            {
                problem(format!("src/lib.rs does not declare `pub mod {m};`"));
            }
        }
    }

    // one entry
    let mut names: Vec<(String, String)> = vec![];
    for (p, t) in &srcs {
        for n in exports(t) {
            names.push((p.clone(), n));
        }
    }
    let entries = names.iter().filter(|(_, n)| n == ENTRY).count();
    let state = |n: &str| {
        n.starts_with("DKRT_")
            && n.chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
    };
    for (p, n) in &names {
        if n != ENTRY && !state(n) {
            problem(format!(
                "{p} exports `{n}`: the only exported entry of a service is `{ENTRY}`, which carries its ProviderRow (no second row symbol)"
            ));
        }
    }
    if entries > 1 {
        problem(format!("`{ENTRY}` is defined {entries} times"));
    }

    // declarations equal the manifest
    let (kinds, row) = manifest(sdk, &name)?;
    let provided = provided_imports(sdk, &name)?;
    for p in check_dks(dir, row, &provided, !row, &srcs) {
        problem(p);
    }
    for p in fill_problems(dir, root) {
        problem(p);
    }
    for p in hook_site_problems(dir, root) {
        problem(p);
    }
    for p in row_anchor_problems(&name, &root.join("ports/fw")) {
        problem(p);
    }
    if !row && !dir.join("dks/module.toml").is_file() {
        problem(format!(
            "{} has no [[service]] row named `{name}`",
            sdk.display()
        ));
    }
    // the service takes its kinds from the `service!` call (`Provider` has no `declare`)
    let dks_lib = std::fs::read_to_string(dir.join("dks/src/lib.rs")).unwrap_or_default();
    match provider_kinds(&dks_lib, &name, &kinds) {
        Some((decl, bad)) => {
            for b in bad {
                problem(b);
            }
            for k in kinds.difference(&decl) {
                problem(format!(
                    "the manifest gives the record kind {k} to `{name}`, but the service! call does not declare it"
                ));
            }
        }
        None if !dks_lib.is_empty() => problem(format!(
            "dks/src/lib.rs has no `service!(Owner, \"{name}\", KINDS, parts = [...])` call"
        )),
        None => {}
    }
    Ok(out)
}

/// `patchkit service-check DIR... [--sdk FILE]`.
pub fn run(args: &[String]) -> Result<()> {
    let mut dirs = vec![];
    let mut sdk = PathBuf::from("sdk/sdk.toml");
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--sdk" {
            sdk = PathBuf::from(args.get(i + 1).ok_or_else(|| err!("--sdk needs a file"))?);
            i += 2;
        } else {
            dirs.push(PathBuf::from(&args[i]));
            i += 1;
        }
    }
    if dirs.is_empty() {
        return Err(err!(
            "usage: patchkit service-check DIR... [--sdk sdk/sdk.toml]"
        ));
    }
    let mut bad = 0;
    for d in &dirs {
        let found = check(d, &sdk)?;
        for p in &found {
            eprintln!("{p}");
        }
        if found.is_empty() {
            println!("{}: ok", d.display());
        }
        bad += found.len();
    }
    if bad > 0 {
        return Err(err!(
            "{bad} problem{} in the service structure",
            if bad == 1 { "" } else { "s" }
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The `patches` list of `service!` has the length of each patch between its name and its function; `service-check` reads the names and the filter as for a hook.
    #[test]
    fn the_entries_of_a_service_call_are_listed_with_their_filter() {
        let lib = "dkrt_svc_rt::service!(S, \"s\", &[], parts = [], hooks = [(\"cf.a.hook.h\", hooks::h, optional), (\"cf.a.hook.g\", hooks::g)], fills = [(\"slot\", hooks::f, card = \"slots\")],\n\
             patches = [(\"cf.a.hook.p\", 4, S::table), (\"cf.a.hook.q\", 2, S::count, sample_pool = \"ddr\")],\n exports = [])";
        let named = |key: &str| service_list(lib, key).unwrap();
        assert_eq!(
            named("patches"),
            [
                ("cf.a.hook.p".to_string(), None),
                (
                    "cf.a.hook.q".to_string(),
                    Some(Filter::Capability("sample_pool".into(), "ddr".into()))
                )
            ]
        );
        assert_eq!(
            named("hooks"),
            [
                ("cf.a.hook.h".to_string(), Some(Filter::Optional)),
                ("cf.a.hook.g".to_string(), None)
            ]
        );
        assert_eq!(
            named("fills"),
            [(
                "slot".to_string(),
                Some(Filter::Capability("card".into(), "slots".into()))
            )]
        );
        assert!(
            service_list(
                "service!(S, \"s\", &[], parts = [], hooks = [], fills = [])",
                "patches"
            )
            .is_none()
        );
    }

    fn committed_ports() -> crate::port::Registry {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ports");
        crate::port::Registry::from_dir(&root).unwrap()
    }

    /// A hook that a committed port of a device it is for does not declare is an error unless the hook is `optional`; limited to the devices that declare it, it is none.
    #[test]
    fn a_required_hook_with_no_site_on_a_port_is_refused_and_an_optional_one_is_not() {
        let reg = committed_ports();
        let runtime = runtime_devices();
        // a hook that some ports of the runtime devices declare and others do not (the lfo service's third wave name)
        let name = "cf.lfo.hook.wave_name3".to_string();
        let lacking: Vec<&crate::port::Port> = reg
            .ports
            .iter()
            .filter(|p| runtime.contains(&p.port.device) && p.hook(&name).is_none())
            .collect();
        let having: Vec<&crate::port::Port> = reg
            .ports
            .iter()
            .filter(|p| p.hook(&name).is_some())
            .collect();
        assert!(!lacking.is_empty() && !having.is_empty());
        let found = crate::port::hooks_missing_on_ports(
            &[(name.clone(), vec![], false)],
            &runtime,
            &[],
            &reg,
        );
        assert_eq!(found.len(), lacking.len(), "{found:?}");
        for p in &lacking {
            assert!(found.iter().any(|f| f.contains(&p.id())), "{found:?}");
        }
        // optional: installs exactly where the port declares the site, so no port is an error
        assert!(
            crate::port::hooks_missing_on_ports(
                &[(name.clone(), vec![], true)],
                &runtime,
                &[],
                &reg
            )
            .is_empty()
        );
        // limited to the devices of the ports that declare it
        let devices: Vec<String> = having.iter().map(|p| p.port.device.clone()).collect();
        assert!(
            crate::port::hooks_missing_on_ports(&[(name, devices, false)], &runtime, &[], &reg)
                .is_empty()
        );
    }

    /// `service-check` and the packer share `port::hooks_missing_on_ports`: the same hook gives the same line, and a service folder checked without a `ports/` folder is a problem
    /// when a hook needs the check (and none when every hook is optional).
    #[test]
    fn the_site_check_of_service_check_is_the_packers_and_a_missing_ports_folder_is_a_problem() {
        let tmp = std::env::temp_dir().join(format!("sc-hooks-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let dir = tmp.join("svc");
        std::fs::create_dir_all(dir.join("dks")).unwrap();
        let module = |optional: bool| {
            std::fs::write(
                dir.join("dks/module.toml"),
                format!(
                    "[[hook]]\nname = \"cf.lfo.hook.wave_name3\"\nentry = \"f\"\noptional = {optional}\n"
                ),
            )
            .unwrap();
        };
        // no ports folder under the root
        module(false);
        let none = hook_site_problems(&dir, &tmp);
        assert!(
            none.len() == 1 && none[0].contains("without the committed ports"),
            "{none:?}"
        );
        module(true);
        assert!(
            hook_site_problems(&dir, &tmp).is_empty(),
            "optional: nothing to check"
        );
        // with the committed ports: the lines are the packer's
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        module(false);
        let found = hook_site_problems(&dir, &root);
        let shared = crate::port::hooks_missing_on_ports(
            &[("cf.lfo.hook.wave_name3".into(), vec![], false)],
            &crate::port::target_devices([]),
            &[],
            &committed_ports(),
        );
        assert!(!shared.is_empty());
        assert_eq!(
            found,
            shared
                .iter()
                .map(|l| format!("dks/module.toml: {l}"))
                .collect::<Vec<_>>()
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// A refused capability filter in a `module.toml` entry is reported: an unknown key, an unknown word, and a filter beside `devices`.
    #[test]
    fn a_refused_filter_of_a_manifest_entry_is_reported() {
        let one = |text: &str| {
            let t: toml::Table = text.parse().unwrap();
            let mut problems = vec![];
            let d = manifest_devices("[[hook]] `h`", &t, &mut problems);
            (d, problems)
        };
        let (d, p) = one("when = { sample_pool = \"ddr\" }");
        assert!(p.is_empty() && !d.is_empty(), "{p:?}");
        let (d, p) = one("when = { colour = \"red\" }");
        assert!(
            d.is_empty() && p[0].contains("not a [capabilities] key"),
            "{p:?}"
        );
        let (_, p) = one("when = { sample_pool = \"swap\" }");
        assert!(p[0].contains("is not one of"), "{p:?}");
        let (_, p) = one("devices = [\"x\"]\nwhen = { sample_pool = \"ddr\" }");
        assert!(p[0].contains("two filters"), "{p:?}");
    }
}

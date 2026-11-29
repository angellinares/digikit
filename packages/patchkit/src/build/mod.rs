//! `patchkit build`: module sources -> `.dko.json` objects.
//!
//! For every `[[object]]` of a module's `module.toml` that lists `sources`, the sources are compiled by the pinned toolchain (ColdFire
//! C and assembly: m68k-elf gcc/as; ColdFire Rust: a `Cargo.toml` as the only source; SHARC+: Selache as a library), turned into
//! the canonical object JSON and written to the object's `path`. Every instruction is re-decoded by our own decoders, so a toolchain
//! encoding bug cannot reach an image (ColdFire: [`cf::check_isa`]; SHARC+: [`sharc_obj`]); both run in this process.
//!
//! Where an object is written: a `core/*` module (`category = "core"`) keeps its objects in the module (`build/x.dko.json`, committed: the
//! workbench and the browser patch without a toolchain). Every other module (content modules, test fixtures, imported modules) is
//! build output: its objects go to the cache `out/cache/dko/<module id>/<src12>/<object path>`, where `<src12>` is the first 12 digits of the
//! object's `source_sha256` (so builds of other commits sit beside this one). [`object_file_at`] names the file.
//!
//! An object whose `source_sha256` equals the hash of its sources now, and, for a SHARC+ object, whose `selache_rev` is the pinned one,
//! is not compiled ("unchanged"). `--check` rebuilds and
//! compares with the stored object, ignoring the `*_sha256` keys of the toolchain record (they name the local binaries).
//!
//! Library entry points for the command line and the desktop app: [`build_module`], [`module_status`], [`link_sources`], and
//! [`load_object`], which the module library uses to build a stale object on demand.

pub mod cf;
pub mod elf;
pub mod module_files;
pub mod rust;
pub mod sharc;
pub mod sharc_legal;
pub mod sharc_obj;
pub mod show;
pub mod test_source;
pub mod toolchain;
pub mod wire;
mod workbench;
pub use workbench::{Generated, TsFile, generate as workbench_generate};

use crate::dko::Dko;
use crate::error::*;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use toolchain::Env;

#[derive(Clone, Debug, Default)]
pub struct BuildOptions {
    /// The repository root: tools, caches and the shared include directories.
    pub root: PathBuf,
    /// Build nothing; fail when a committed object differs from a fresh build.
    pub check: bool,
    /// Rebuild objects whose source hash is unchanged.
    pub force: bool,
    /// Build options for DSP sources (`#ifdef NAME`). They need `out`.
    pub defines: Vec<String>,
    /// Write the objects under this directory (at their `path`) instead of into the module.
    pub out: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// Compiled and written.
    Built,
    /// The committed object carries the hash of the sources: not compiled.
    Unchanged,
    /// `--check`: the committed object equals a fresh build.
    Current,
}

#[derive(Clone, Debug)]
pub struct ObjectReport {
    /// Where the object is (written to, or checked).
    pub path: PathBuf,
    pub status: Status,
    /// ColdFire and SHARC+ instructions re-decoded (a built object).
    pub instructions: Option<u64>,
}

#[derive(Clone, Debug, Default)]
pub struct BuildReport {
    pub objects: Vec<ObjectReport>,
}

impl BuildReport {
    /// One line per object.
    pub fn lines(&self) -> Vec<String> {
        self.objects
            .iter()
            .map(|o| match o.status {
                Status::Unchanged => format!("{}: unchanged", o.path.display()),
                Status::Current => format!("{}: current", o.path.display()),
                Status::Built => format!(
                    "{}: {} instructions re-decoded OK",
                    o.path.display(),
                    o.instructions.unwrap_or(0)
                ),
            })
            .collect()
    }
}

/// The parts of a `module.toml` the build reads.
#[derive(Deserialize)]
pub struct ModuleToml {
    module: ModuleHead,
    #[serde(default)]
    object: Vec<ObjectToml>,
    /// The system package (`[system_package]`): one more Rust object of the module, built and checked like the others but not linked into the image;
    /// `patchkit syspkg build` packs it (docs/plans/resident-core-and-system-package.md).
    #[serde(default)]
    system_package: Option<ObjectToml>,
    /// An object that `patchkit syspkg build --part` links into the system package (`[package_part]`: the DIGIKIT menu's C object). It is built and checked like the
    /// others and is not linked into the image.
    #[serde(default)]
    package_part: Option<ObjectToml>,
}

#[derive(Deserialize)]
struct ModuleHead {
    id: String,
    category: String,
    name: Option<String>,
}

#[derive(Deserialize)]
struct ObjectToml {
    path: String,
    #[serde(default)]
    sources: Vec<String>,
    /// Rust only: the crate's cargo features (`--features`).
    #[serde(default)]
    features: Vec<String>,
    /// Rust only: `false` builds with `--no-default-features`.
    #[serde(default = "yes")]
    default_features: bool,
}

fn yes() -> bool {
    true
}

impl ObjectToml {
    /// The cargo flags that select the crate's features: part of the object's source hash.
    fn cargo_flags(&self) -> Vec<String> {
        let mut flags = vec![];
        if !self.default_features {
            flags.push("--no-default-features".to_string());
        }
        if !self.features.is_empty() {
            flags.push("--features".to_string());
            flags.push(self.features.join(","));
        }
        flags
    }
}

impl ModuleToml {
    pub fn parse(text: &str) -> Result<ModuleToml> {
        toml::from_str(text).map_err(|e| err!("module.toml: {e}"))
    }

    fn workbench_header(&self, root: &Path, moddir: &Path) -> Result<Option<workbench::Header>> {
        workbench::Header::read(root, moddir, self.id(), self.module.name.as_deref())
    }

    /// The object that takes the generated query source: the first ColdFire object with a C source (two would define it twice).
    fn query_object(&self) -> Option<&ObjectToml> {
        self.built().find(|o| {
            kind_of(&o.sources) == Kind::Cf && o.sources.iter().any(|s| s.ends_with(".c"))
        })
    }

    /// The source paths of `o`: its own, and the generated query source when `o` takes it.
    fn source_paths(
        &self,
        moddir: &Path,
        o: &ObjectToml,
        header: Option<&workbench::Header>,
    ) -> Vec<PathBuf> {
        let mut paths: Vec<PathBuf> = o.sources.iter().map(|s| moddir.join(s)).collect();
        if let Some(generated) = header.and_then(workbench::Header::queries_source)
            && self.query_object().is_some_and(|q| q.path == o.path)
        {
            paths.push(generated.to_path_buf());
        }
        paths
    }

    pub fn id(&self) -> &str {
        &self.module.id
    }

    /// `[module] name`, the name the device shows.
    pub fn name(&self) -> Option<&str> {
        self.module.name.as_deref()
    }

    /// Every object the build makes: the `[[object]]` list, the `[system_package]` object and the `[package_part]` object.
    fn built(&self) -> impl Iterator<Item = &ObjectToml> {
        self.object
            .iter()
            .chain(self.system_package.iter())
            .chain(self.package_part.iter())
    }

    /// A content module: its objects are build output (the cache), not committed.
    pub fn is_content(&self) -> bool {
        self.module.category != "core"
    }

    /// Is the object at `path` of a content module built from sources (and so stored in the cache)?
    pub fn builds(&self, path: &str) -> bool {
        self.is_content()
            && self
                .built()
                .any(|o| o.path == path && !o.sources.is_empty())
    }
}

fn manifest(moddir: &Path) -> Result<ModuleToml> {
    let p = moddir.join("module.toml");
    ModuleToml::parse(&toolchain::read_text(&p)?).map_err(|e| err!("{}: {e}", p.display()))
}

/// The generated TypeScript settings file of the module in `moddir`; `None` when it has no `workbench.toml`.
pub fn workbench_ts(moddir: &Path) -> Result<Option<TsFile>> {
    let manifest = manifest(moddir)?;
    TsFile::read(moddir, manifest.id(), manifest.module.name.as_deref())
}

/// The least runtime a packed module needs for its Workbench settings descriptor: 0 without `workbench.toml` or with a version 1
/// descriptor, `[runtime] workbench_typed` of sdk/sdk.toml for version 2.
pub fn workbench_runtime_floor(moddir: &Path) -> Result<u32> {
    let manifest = manifest(moddir)?;
    workbench::runtime_floor(moddir, manifest.id(), manifest.module.name.as_deref())
}

/// The descriptor bytes patchkit generates for the Workbench settings of the module in `moddir`; `None` without `workbench.toml`.
pub fn workbench_descriptor(moddir: &Path) -> Result<Option<Vec<u8>>> {
    let manifest = manifest(moddir)?;
    workbench::descriptor(moddir, manifest.id(), manifest.module.name.as_deref())
}

/// The object cache of a repository: `out/cache/dko`.
pub fn cache_dir(root: &Path) -> PathBuf {
    root.join("out/cache/dko")
}

/// Entries of one object kept in the cache (the newest by modification time; a use touches its entry).
const KEEP_ENTRIES: usize = 3;

/// An entry used within this time is never evicted: another process (a gate job, another lane that shares `out/`) may have just chosen
/// it and be about to read it.
const EVICT_MIN_AGE: std::time::Duration = std::time::Duration::from_secs(3600);

/// The directory of a content module's objects in the cache. A build with defines has its own directory, so objects of different
/// define sets never share a file.
fn module_cache_dir(env: &Env, m: &ModuleToml) -> PathBuf {
    let mut dir = m.module.id.clone();
    for d in &env.defines {
        dir.push('+');
        dir.push_str(d);
    }
    cache_dir(&env.root).join(dir)
}

/// Where the object `o` of a module is stored: in the module for `core/*`, else in the cache under the first 12 digits of `hash`, the
/// `source_sha256` of its sources.
fn object_file_at(env: &Env, moddir: &Path, m: &ModuleToml, o: &ObjectToml, hash: &str) -> PathBuf {
    if m.is_content() {
        let key: String = hash.chars().take(12).collect();
        module_cache_dir(env, m).join(key).join(&o.path)
    } else {
        moddir.join(&o.path)
    }
}

/// Mark a cache entry as used now.
fn touch(file: &Path) {
    if let Ok(f) = std::fs::File::options().append(true).open(file) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

/// Remove all but the newest [`KEEP_ENTRIES`] entries of the object `rel` under the module cache directory `dir`.
fn evict(dir: &Path, rel: &str) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(std::time::SystemTime, PathBuf)> = rd
        .filter_map(|e| e.ok())
        .map(|e| e.path().join(rel))
        .filter_map(|f| Some((f.metadata().ok()?.modified().ok()?, f)))
        .collect();
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    let now = std::time::SystemTime::now();
    for (used, f) in entries.into_iter().skip(KEEP_ENTRIES) {
        if now
            .duration_since(used)
            .is_ok_and(|age| age < EVICT_MIN_AGE)
        {
            continue;
        }
        let _ = std::fs::remove_file(&f);
        // the key directory, when nothing else is in it
        let mut d = f.parent();
        while let Some(p) = d {
            if p == dir || std::fs::remove_dir(p).is_err() {
                break;
            }
            d = p.parent();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Sharc,
    Rust,
    Cf,
}

fn kind_of(sources: &[String]) -> Kind {
    let paths: Vec<&Path> = sources.iter().map(Path::new).collect();
    if paths
        .iter()
        .all(|p| p.extension().is_some_and(|e| e == "s"))
        && paths
            .iter()
            .any(|p| p.components().any(|c| c.as_os_str() == "dsp"))
    {
        Kind::Sharc
    } else if paths
        .iter()
        .any(|p| p.file_name().is_some_and(|n| n == "Cargo.toml"))
    {
        Kind::Rust
    } else {
        Kind::Cf
    }
}

/// The include directories of a ColdFire C or assembly object of the module.
pub fn cf_include_dirs(root: &Path, moddir: &Path) -> Vec<PathBuf> {
    let mut v = vec![moddir.join("build/gen"), moddir.join("src")];
    v.extend(
        toolchain::global_include_dirs(true)
            .iter()
            .map(|d| root.join(d)),
    );
    v
}

fn cf_module_include_dirs(
    env: &Env,
    moddir: &Path,
    header: Option<&workbench::Header>,
) -> Vec<PathBuf> {
    let mut dirs = cf_include_dirs(&env.root, moddir);
    if let Some(header) = header {
        dirs.insert(0, header.dir().to_path_buf());
    }
    dirs
}

/// The `source_sha256` a build of the object would write, computed the same way as the builders do and without compiling.
fn source_hash(
    env: &Env,
    moddir: &Path,
    o: &ObjectToml,
    m: &ModuleToml,
    header: Option<&workbench::Header>,
) -> Result<String> {
    let sdk = m.is_content();
    let sources = &o.sources;
    let paths = m.source_paths(moddir, o, header);
    match kind_of(sources) {
        Kind::Sharc => {
            let text = sharc::source_text(&env.root, moddir, &paths, &env.defines)?;
            Ok(sharc::source_hash(&text))
        }
        Kind::Rust => rust::source_sha256(&paths[0], &o.cargo_flags()),
        Kind::Cf => cf::source_digest_with_workbench(
            env,
            &paths,
            &cf_module_include_dirs(env, moddir, header),
            sdk,
            header,
        ),
    }
}

/// Is the object file `path` current: its `source_sha256` is `want` and, when its toolchain record names a `selache_rev`, that is the
/// pinned one. Objects without a `selache_rev` (ColdFire, Rust) are judged by the hash alone.
fn stored_current(path: &Path, want: &str) -> bool {
    let Some(v) = std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
    else {
        return false;
    };
    if v.get("source_sha256").and_then(Value::as_str) != Some(want) {
        return false;
    }
    match v.get("toolchain").and_then(|t| t.get("selache_rev")) {
        Some(r) => r.as_str() == Some(sharc_obj::SELACHE_REV),
        None => true,
    }
}

fn object_unchanged(out: &Path, hash: &str, content: bool) -> bool {
    let same = stored_current(out, hash);
    if same && content {
        touch(out);
    }
    same
}

/// Is the stored object of every object with sources current with its sources? One entry per such object: (its path, unchanged).
pub fn module_status(root: &Path, moddir: &Path) -> Result<Vec<(String, bool)>> {
    let env = Env::new(root);
    let m = manifest(moddir)?;
    let header = m.workbench_header(&env.root, moddir)?;
    m.built()
        .filter(|o| !o.sources.is_empty())
        .map(|o| {
            let hash = source_hash(&env, moddir, o, &m, header.as_ref())?;
            let file = object_file_at(&env, moddir, &m, o, &hash);
            Ok((
                o.path.clone(),
                object_unchanged(&file, &hash, m.is_content()),
            ))
        })
        .collect()
}

/// The stored file of every object of the module that lists sources, for the sources now: (its path, the file). Nothing is built.
pub fn object_files(root: &Path, moddir: &Path) -> Result<Vec<(String, PathBuf)>> {
    let env = Env::new(root);
    let m = manifest(moddir)?;
    let header = m.workbench_header(&env.root, moddir)?;
    m.built()
        .filter(|o| !o.sources.is_empty())
        .map(|o| {
            let hash = source_hash(&env, moddir, o, &m, header.as_ref())?;
            Ok((o.path.clone(), object_file_at(&env, moddir, &m, o, &hash)))
        })
        .collect()
}

/// Canonical JSON: keys sorted (the map of `serde_json::Value` is ordered), one space of indent per level, a newline at the end.
pub fn pretty(v: &Value) -> Result<String> {
    use serde::Serialize;
    let mut buf = Vec::new();
    let fmt = serde_json::ser::PrettyFormatter::with_indent(b" ");
    v.serialize(&mut serde_json::Serializer::with_formatter(&mut buf, fmt))?;
    buf.push(b'\n');
    String::from_utf8(buf).map_err(|e| err!("{e}"))
}

/// An object as the canonical JSON text.
pub fn to_text(o: &Dko) -> Result<String> {
    pretty(&serde_json::to_value(o)?)
}

/// The committed object with the local binary hashes of the toolchain record left out.
pub fn comparable(mut v: Value) -> Value {
    if let Some(Value::Object(t)) = v.get_mut("toolchain") {
        t.retain(|k, _| !k.ends_with("_sha256"));
    }
    v
}

fn build_object(
    env: &Env,
    moddir: &Path,
    o: &ObjectToml,
    defines: &[String],
    m: &ModuleToml,
    header: Option<&workbench::Header>,
) -> Result<Dko> {
    let sdk = m.is_content();
    let paths = m.source_paths(moddir, o, header);
    match kind_of(&o.sources) {
        Kind::Sharc => {
            let text = sharc::source_text(&env.root, moddir, &paths, defines)?;
            let obj = sharc::sharc_object(&text)?;
            // The register contract (sdk/dsp/REGISTERS.md): a warning for now, never a failed build. Only content modules are checked
            // (`sdk` is `is_content()`): a `core/*` module implements the contract (the adapters, the stock-code hooks), so it is not held to it.
            if sdk {
                for p in sharc::rule_problems(&obj) {
                    eprintln!("{}", sharc::rule_warning_line(m.id(), &p));
                }
            }
            Ok(obj)
        }
        k => {
            if !defines.is_empty() {
                return Err(err!("--define applies to DSP sources only"));
            }
            if k == Kind::Rust {
                // A Rust crate: the manifest is the only source entry
                if paths.len() != 1 {
                    return Err(err!(
                        "a Rust object lists its Cargo.toml as the only source"
                    ));
                }
                let (proto, sha, toolchain) = rust::object_proto(env, &paths[0], &o.cargo_flags())?;
                cf::dko_from_proto(&proto, sha, toolchain)
            } else {
                cf::cf_object_with_workbench(
                    env,
                    &paths,
                    &cf_module_include_dirs(env, moddir, header),
                    sdk,
                    header,
                )
            }
        }
    }
}

/// Write an object file in one step (a rename), so a reader that runs at the same time never sees half a file. A file that already has
/// this text is left alone, so a complete cache entry is never replaced.
fn write_object(path: &Path, text: &str) -> Result<()> {
    if std::fs::read_to_string(path).is_ok_and(|t| t == text) {
        return Ok(());
    }
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).map_err(|e| err!("{}: {e}", d.display()))?;
    }
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp-{}-{n}", std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| err!("{}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| err!("{}: {e}", path.display()))
}

/// Read an existing object without hashing sources or starting a build. Generation
/// uses cached declarations to bootstrap headers that the next build may need.
pub fn read_cached_object(env: &Env, moddir: &Path, m: &ModuleToml, rel: &str) -> Result<String> {
    let o = m
        .built()
        .find(|o| o.path == rel)
        .ok_or_else(|| err!("{rel}: not an object of the module"))?;
    if !m.is_content() {
        return toolchain::read_text(&moddir.join(&o.path));
    }
    // no hashing here: the newest entry
    let dir = module_cache_dir(env, m);
    let newest = std::fs::read_dir(&dir)
        .map_err(|e| err!("{}: {e}", dir.display()))?
        .filter_map(|e| e.ok())
        .map(|e| e.path().join(&o.path))
        .filter_map(|f| Some((f.metadata().ok()?.modified().ok()?, f)))
        .max_by_key(|(t, _)| *t)
        .map(|(_, f)| f)
        .ok_or_else(|| err!("{}: no cached {rel}", dir.display()))?;
    toolchain::read_text(&newest)
}

/// The text of the object `rel` of the content module in `moddir`, for the module library: the stored object when its `source_sha256`
/// is the hash of the sources now, else a fresh build, which is also stored. The error names the missing toolchain when there is one.
pub fn load_object(env: &Env, moddir: &Path, m: &ModuleToml, rel: &str) -> Result<String> {
    // threads of one process (the tests) that need the same object build it once
    static BUILDING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one_at_a_time = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    let o = m
        .built()
        .find(|o| o.path == rel)
        .ok_or_else(|| err!("{rel}: not an object of the module"))?;
    let header = m.workbench_header(&env.root, moddir)?;
    let want = source_hash(env, moddir, o, m, header.as_ref())
        .map_err(|e| err!("{}: {rel}: cannot hash the sources: {e}", moddir.display()))?;
    let file = object_file_at(env, moddir, m, o, &want);
    if stored_current(&file, &want)
        && let Ok(t) = std::fs::read_to_string(&file)
    {
        if m.is_content() {
            touch(&file);
        }
        return Ok(t);
    }
    // the define set of the env: SHARC+ sources take it as `#ifdef` names, C sources as `-D` (the compiler step reads `env.defines`)
    let defines = if kind_of(&o.sources) == Kind::Sharc {
        env.defines.clone()
    } else {
        vec![]
    };
    let obj = build_object(env, moddir, o, &defines, m, header.as_ref())
        .map_err(|e| err!("{}: {rel}: build failed: {e}", moddir.display()))?;
    let text = to_text(&obj)?;
    write_object(&file, &text)?;
    if m.is_content() {
        evict(&module_cache_dir(env, m), &o.path);
    }
    Ok(text)
}

/// Build every object of a module that lists sources. With `defines` (build options for the DSP sources) the stored objects are not
/// touched: the objects go under `out` at their `path`.
pub fn build_module(moddir: &Path, opts: &BuildOptions) -> Result<BuildReport> {
    if !opts.defines.is_empty() && (opts.check || opts.out.is_none()) {
        return Err(err!(
            "--define needs --out and cannot be combined with --check"
        ));
    }
    let env = Env::new(&opts.root);
    let m = manifest(moddir)?;
    let header = m.workbench_header(&env.root, moddir)?;
    let mut report = BuildReport::default();
    for o in m.built().filter(|o| !o.sources.is_empty()) {
        let hash = source_hash(&env, moddir, o, &m, header.as_ref())?;
        let stored = |h: &str| object_file_at(&env, moddir, &m, o, h);
        if !opts.check
            && opts.defines.is_empty()
            && !opts.force
            && object_unchanged(&stored(&hash), &hash, m.is_content())
        {
            report.objects.push(ObjectReport {
                path: stored(&hash),
                status: Status::Unchanged,
                instructions: None,
            });
            continue;
        }
        let obj = build_object(&env, moddir, o, &opts.defines, &m, header.as_ref())?;
        let out = match &opts.out {
            Some(d) => d.join(&o.path),
            None => stored(&hash),
        };
        let n = obj
            .toolchain
            .get("instructions_redecoded")
            .and_then(|s| s.parse().ok());
        if opts.check {
            // Current: equal to a fresh build (which also carries the ISA record of the code) and written in the canonical form
            // that `patchkit build` writes, so a hand-edited or reformatted file is stale.
            let current = match std::fs::read_to_string(&out) {
                Ok(text) => match serde_json::from_str::<Value>(&text) {
                    Ok(v) => {
                        pretty(&v)? == text
                            && comparable(v) == comparable(serde_json::to_value(&obj)?)
                    }
                    Err(_) => false,
                },
                Err(_) => false,
            };
            // A cache entry is output, keyed by the hash of its sources: a missing one (another process may have evicted it) is made,
            // not reported stale. Only a stored object that differs from a fresh build is stale.
            let missing = !out.exists();
            if !current && missing && m.is_content() && opts.out.is_none() {
                write_object(&out, &to_text(&obj)?)?;
            } else if !current {
                return Err(err!(
                    "{} is stale: mise run module:build -- {}",
                    out.display(),
                    moddir.display()
                ));
            }
            report.objects.push(ObjectReport {
                path: out,
                status: Status::Current,
                instructions: n,
            });
        } else {
            write_object(&out, &to_text(&obj)?)?;
            if opts.out.is_none() && m.is_content() {
                evict(&module_cache_dir(&env, &m), &o.path);
            }
            report.objects.push(ObjectReport {
                path: out,
                status: Status::Built,
                instructions: n,
            });
        }
    }
    Ok(report)
}

/// The directories of the modules `ids` name, in the order of `ids`; an id no module root has is an error.
pub fn module_dirs(root: &Path, ids: &[String]) -> Result<Vec<(String, PathBuf)>> {
    let mut found: HashMap<String, PathBuf> = HashMap::new();
    for d in all_modules(root, None) {
        if let Ok(t) = std::fs::read_to_string(d.join("module.toml"))
            && let Ok(m) = ModuleToml::parse(&t)
            && ids.iter().any(|i| i == m.id())
        {
            found.insert(m.id().to_string(), d);
        }
    }
    ids.iter()
        .map(|i| {
            found
                .remove(i)
                .map(|d| (i.clone(), d))
                .ok_or_else(|| err!("unknown module {i:?}"))
        })
        .collect()
}

/// The committed module roots and the extra roots of PATCHKIT_MODULES.
pub fn module_roots(root: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = crate::module::REPO_MODULE_ROOTS
        .iter()
        .map(|r| root.join(r))
        .collect();
    if let Some(p) = std::env::var_os("PATCHKIT_MODULES") {
        v.extend(std::env::split_paths(&p).filter(|p| !p.as_os_str().is_empty()));
    }
    v
}

fn find_manifests(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            find_manifests(&p, out);
        } else if p.file_name().is_some_and(|n| n == "module.toml") {
            out.push(p.parent().unwrap().to_path_buf());
        }
    }
}

/// Every module directory under the given roots (default: [`module_roots`]), sorted.
pub fn all_modules(root: &Path, only: Option<&Path>) -> Vec<PathBuf> {
    let roots = match only {
        Some(r) => vec![r.to_path_buf()],
        None => module_roots(root),
    };
    let mut v = vec![];
    for r in &roots {
        find_manifests(r, &mut v);
    }
    v.sort();
    v.dedup();
    v
}

/// A module directory from a path (relative to the working directory or the repository) or from a module id.
pub fn resolve_module(root: &Path, arg: &str) -> Result<PathBuf> {
    for base in [PathBuf::new(), root.to_path_buf()] {
        let p = base.join(arg);
        if p.join("module.toml").is_file() {
            return Ok(if p.is_absolute() {
                p
            } else {
                std::env::current_dir().unwrap_or_default().join(p)
            });
        }
    }
    #[derive(Deserialize)]
    struct Id {
        module: IdModule,
    }
    #[derive(Deserialize)]
    struct IdModule {
        id: String,
    }
    for d in all_modules(root, None) {
        if let Ok(t) = std::fs::read_to_string(d.join("module.toml"))
            && let Ok(Id { module }) = toml::from_str::<Id>(&t)
            && module.id == arg
        {
            return Ok(d);
        }
    }
    Err(err!("unknown module {arg:?}"))
}

/// C and assembly sources compiled, merged, linked at `base` against `symmap` and ISA-checked: for unit tests of C routines against
/// firmware addresses (tools/patchkit/pk_cfunit.py). Returns the placed image.
pub fn link_sources(
    root: &Path,
    sources: &[PathBuf],
    base: u32,
    symmap: &HashMap<String, u32>,
    include_dirs: &[PathBuf],
) -> Result<(cf::Linked, std::collections::BTreeMap<String, u32>)> {
    let env = Env::new(root);
    // no SDK link (`sdk` false): a unit test that needs SDK code (dk_text_*, dk_path_*) must opt in
    let proto = cf::proto_of_sources(&env, sources, include_dirs, false)?;
    let linked = cf::link(&proto, base, symmap)?;
    let hist = cf::check_isa(&linked)?;
    Ok((linked, hist))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pk-build-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_sharc_object_from_another_selache_rev_is_stale() {
        let dir = scratch("selache-rev");
        let write = |name: &str, toolchain: &str| {
            let p = dir.join(name);
            std::fs::write(&p, format!("{{\"source_sha256\": \"abc\"{toolchain}}}")).unwrap();
            p
        };
        let pinned = write(
            "pinned.json",
            &format!(
                ", \"toolchain\": {{\"selache_rev\": \"{}\"}}",
                sharc_obj::SELACHE_REV
            ),
        );
        let old = write(
            "old.json",
            ", \"toolchain\": {\"selache_rev\": \"02d6d785\"}",
        );
        let none = write("none.json", "");
        assert!(stored_current(&pinned, "abc"));
        assert!(!stored_current(&old, "abc"));
        assert!(stored_current(&none, "abc"));
        assert!(!stored_current(&pinned, "other"));
    }

    #[test]
    fn a_reader_never_sees_a_partial_object() {
        let dir = scratch("atomic");
        let text = "x".repeat(8 << 20);
        let stop = Arc::new(AtomicBool::new(false));
        let reader = {
            let (dir, text, stop) = (dir.clone(), text.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut seen = 0;
                while !stop.load(Ordering::Relaxed) {
                    for i in 0..20 {
                        if let Ok(t) = std::fs::read_to_string(dir.join(format!("e{i}/o.json"))) {
                            assert_eq!(t.len(), text.len(), "partial entry e{i}");
                            seen += 1;
                        }
                    }
                }
                seen
            })
        };
        for i in 0..20 {
            write_object(&dir.join(format!("e{i}/o.json")), &text).unwrap();
        }
        stop.store(true, Ordering::Relaxed);
        reader.join().unwrap();
        // no temp file is left behind
        for i in 0..20 {
            assert_eq!(
                std::fs::read_dir(dir.join(format!("e{i}")))
                    .unwrap()
                    .count(),
                1
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

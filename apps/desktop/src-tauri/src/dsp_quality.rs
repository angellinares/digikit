//! Run the checkout's offline rig checks and publish the report.
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use patchkit::module::{LibrarySource, ModuleKind, library_with};
use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;

use dsp_quality::Progress as RigProgress;

pub(crate) mod target_fixture;

const RUNS: &str = "out/runs";
const REPORT_LIMIT: u64 = 4 * 1024 * 1024;

#[derive(Serialize)]
pub struct DspQualityRun {
    folder: PathBuf,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DspQualityModule {
    id: String,
    name: String,
    has_rig_cases: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DspQualityReport {
    folder: PathBuf,
    modified_at_ms: u64,
    outcome: String,
}

#[tauri::command]
pub async fn dsp_quality_modules() -> Result<Vec<DspQualityModule>, String> {
    tauri::async_runtime::spawn_blocking(|| modules(&digi_control::runtime_patch::find_root(None)?))
        .await
        .map_err(|e| e.to_string())?
}

fn modules(root: &Path) -> Result<Vec<DspQualityModule>, String> {
    let library = library_with(root, &LibrarySource::default(), false, Some(&[]))
        .map_err(|e| e.to_string())?;
    let mut choices = Vec::new();
    for module in library.modules {
        let info = module.manifest.module;
        if !matches!(info.kind, ModuleKind::Machine | ModuleKind::Fx)
            || info.category == "test"
            || info.id.starts_with("test/")
            || !valid_module_id(&info.id)
        {
            continue;
        }
        let dir = module.dir.join("tests/rig");
        choices.push(DspQualityModule {
            id: info.id,
            name: info.name,
            has_rig_cases: has_rig_cases(&dir).map_err(|e| format!("{}: {e}", dir.display()))?,
        });
    }
    choices.sort_by_cached_key(|module| (module.name.to_lowercase(), module.id.clone()));
    Ok(choices)
}

fn has_rig_cases(dir: &Path) -> io::Result<bool> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let path = entry?.path();
        if path.extension().is_some_and(|ext| ext == "toml") && path.is_file() {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Serialize)]
pub struct DspTargetScenario {
    name: String,
    text: String,
}

#[tauri::command]
pub async fn dsp_target_scenarios(module: String) -> Result<Vec<DspTargetScenario>, String> {
    if !valid_module_id(&module) {
        return Err("Choose a lowercase module ID in author/name form.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = digi_control::runtime_patch::find_root(None)?;
        let library = library_with(&root, &LibrarySource::default(), false, Some(&[]))
            .map_err(|e| e.to_string())?;
        let Some(module) = library.get(&module) else {
            return Ok(Vec::new());
        };
        target_scenarios(&module.dir.join("tests/target"))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn target_scenarios(dir: &Path) -> Result<Vec<DspTargetScenario>, String> {
    const SCRIPT_LIMIT: u64 = 64 * 1024;
    const SCRIPT_COUNT: usize = 32;
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("{}: {error}", dir.display())),
    };
    let read = move || -> io::Result<Vec<DspTargetScenario>> {
        let mut scenarios = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file()
                || !entry
                    .path()
                    .extension()
                    .is_some_and(|extension| extension == "toml")
            {
                continue;
            }
            if scenarios.len() >= SCRIPT_COUNT {
                return Err(io::Error::other("Too many target scenarios"));
            }
            let mut text = String::new();
            File::open(entry.path())?
                .take(SCRIPT_LIMIT + 1)
                .read_to_string(&mut text)?;
            if text.len() as u64 > SCRIPT_LIMIT {
                return Err(io::Error::other("Target scenario exceeds 64 KiB"));
            }
            scenarios.push(DspTargetScenario {
                name: entry.file_name().to_string_lossy().into_owned(),
                text,
            });
        }
        scenarios.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(scenarios)
    };
    read().map_err(|error| format!("{}: {error}", dir.display()))
}

#[tauri::command]
pub async fn dsp_quality_run(
    module: String,
    progress: Channel<RigProgress>,
) -> Result<DspQualityRun, String> {
    if !valid_module_id(&module) {
        return Err("Choose a lowercase module ID in author/name form.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = digi_control::runtime_patch::find_root(None)?;
        let root = fs::canonicalize(&root).map_err(|e| format!("{}: {e}", root.display()))?;
        run(&root, &module, progress)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn dsp_quality_reports(module: String) -> Result<Vec<DspQualityReport>, String> {
    if !valid_module_id(&module) {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = digi_control::runtime_patch::find_root(None)?;
        let root = fs::canonicalize(&root).map_err(|e| format!("{}: {e}", root.display()))?;
        reports(&root, &module)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn valid_module_id(module: &str) -> bool {
    let valid_part = |part: &str| {
        !part.is_empty()
            && !part.starts_with('-')
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    };
    module
        .split_once('/')
        .is_some_and(|(author, name)| valid_part(author) && valid_part(name))
}

fn require_directory(dir: &Path) -> io::Result<()> {
    if !fs::symlink_metadata(dir)?.is_dir() || fs::canonicalize(dir)? != dir {
        return Err(io::Error::other(format!(
            "{} must be a regular directory inside the checkout.",
            dir.display()
        )));
    }
    Ok(())
}

fn runs_directory(root: &Path, create: bool) -> io::Result<PathBuf> {
    for relative in ["out", RUNS] {
        let dir = root.join(relative);
        if create {
            match fs::create_dir(&dir) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e),
            }
        }
        require_directory(&dir)?;
    }
    Ok(root.join(RUNS))
}

fn reserve_folder(root: &Path) -> Result<PathBuf, String> {
    let runs =
        runs_directory(root, true).map_err(|e| format!("{}: {e}", root.join(RUNS).display()))?;
    let folder = tempfile::Builder::new()
        .prefix("dsp-quality-")
        .tempdir_in(runs)
        .map_err(|e| format!("Could not reserve a DSP quality report folder: {e}"))?
        .keep();
    Ok(Path::new(RUNS).join(folder.file_name().expect("temporary directory name")))
}

fn reports(root: &Path, module: &str) -> Result<Vec<DspQualityReport>, String> {
    let entries = match runs_directory(root, false).and_then(fs::read_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{}: {e}", root.join(RUNS).display())),
    };
    let mut matches: Vec<_> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let folder = entry.path();
            require_directory(&folder).ok()?;
            folder.to_str()?;
            let (report, modified_at) = read_report(&folder, module).ok()?;
            if !report["scope"].is_string()
                || !report["sampleRate"].as_f64().is_some_and(|rate| {
                    rate > 0.0 && rate <= 9_007_199_254_740_991.0 && rate.fract() == 0.0
                })
                || !report["files"].is_array()
                || !report["comparisons"].is_array()
                || !report["diagnostics"].is_array()
            {
                return None;
            }
            let modified_at_ms = modified_at
                .duration_since(UNIX_EPOCH)
                .ok()
                .and_then(|age| u64::try_from(age.as_millis()).ok())
                .unwrap_or_default();
            let outcome = report["outcome"].as_str()?.to_owned();
            Some((
                modified_at,
                DspQualityReport {
                    folder,
                    modified_at_ms,
                    outcome,
                },
            ))
        })
        .collect();
    matches.sort_by(|(a_time, a), (b_time, b)| b_time.cmp(a_time).then(a.folder.cmp(&b.folder)));
    Ok(matches.into_iter().map(|(_, report)| report).collect())
}

fn run(root: &Path, module: &str, progress: Channel<RigProgress>) -> Result<DspQualityRun, String> {
    let folder = root.join(reserve_folder(root)?);
    let mut channel = Some(progress);
    dsp_quality::write_report(
        root,
        module,
        &folder,
        &[dsp_quality::Format::Json, dsp_quality::Format::Html],
        Default::default(),
        Some(&mut |event| {
            if channel
                .as_ref()
                .is_some_and(|progress| progress.send(event).is_err())
            {
                channel = None;
            }
        }),
    )?;
    check_report(&folder, module)?;
    Ok(DspQualityRun { folder })
}

fn check_report(folder: &Path, module: &str) -> Result<(), String> {
    read_report(folder, module).map(|_| ())
}

fn read_report(folder: &Path, module: &str) -> Result<(Value, SystemTime), String> {
    let path = folder.join("quality.json");
    let result = (|| {
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.is_file() || fs::canonicalize(&path)? != path {
            return Err(io::Error::other("expected a regular report file"));
        }
        if metadata.len() > REPORT_LIMIT {
            return Err(io::Error::other("file exceeds the report size limit"));
        }
        let mut data = Vec::new();
        File::open(path)?
            .take(REPORT_LIMIT + 1)
            .read_to_end(&mut data)?;
        if data.len() as u64 > REPORT_LIMIT {
            return Err(io::Error::other("file exceeds the report size limit"));
        }
        Ok((data, metadata.modified().unwrap_or(UNIX_EPOCH)))
    })();
    let (data, modified_at) = result.map_err(|e| format!("quality.json: {e}"))?;
    Ok((parse_report(&data, module)?, modified_at))
}

pub(crate) fn parse_report(data: &[u8], module: &str) -> Result<Value, String> {
    let report: Value = serde_json::from_slice(data).map_err(|e| format!("quality.json: {e}"))?;
    if report["schema"] == "dk.module-quality/1"
        && report["module"] == module
        && matches!(report["outcome"].as_str(), Some("pass" | "fail"))
    {
        Ok(report)
    } else {
        Err(format!(
            "quality.json is not a module quality report for {module}."
        ))
    }
}

#[cfg(test)]
mod tests;

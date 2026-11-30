//! Run the checkout's offline rig checks and publish the report.
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use patchkit::module::{LibrarySource, ModuleKind, library_with};
use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;

use dsp_fixture::{
    REPORT_LIMIT, TargetScenario, require_directory, target_scenarios, valid_module_id,
};
use dsp_quality::Progress as RigProgress;

pub(crate) mod target_fixture;

use crate::state_dirs::StateDirs;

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

#[tauri::command]
pub async fn dsp_target_scenarios(module: String) -> Result<Vec<TargetScenario>, String> {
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

#[tauri::command]
pub async fn dsp_quality_run(
    dirs: tauri::State<'_, StateDirs>,
    module: String,
    progress: Channel<RigProgress>,
) -> Result<DspQualityRun, String> {
    if !valid_module_id(&module) {
        return Err("Choose a lowercase module ID in author/name form.".into());
    }
    let runs = dirs.runs();
    tauri::async_runtime::spawn_blocking(move || {
        let root = digi_control::runtime_patch::find_root(None)?;
        let root = fs::canonicalize(&root).map_err(|e| format!("{}: {e}", root.display()))?;
        run(&root, &runs, &module, progress)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn dsp_quality_reports(
    dirs: tauri::State<'_, StateDirs>,
    module: String,
) -> Result<Vec<DspQualityReport>, String> {
    if !valid_module_id(&module) {
        return Ok(Vec::new());
    }
    let runs = dirs.runs();
    tauri::async_runtime::spawn_blocking(move || reports(&runs, &module))
        .await
        .map_err(|e| e.to_string())?
}

/// The report folders' parent, made first when `create`; it must be a regular directory (a link is followed once, here, not inside it).
fn runs_folder(runs: &Path, create: bool) -> io::Result<PathBuf> {
    if create {
        fs::create_dir_all(runs)?;
    }
    let dir = fs::canonicalize(runs)?;
    require_directory(&dir)?;
    Ok(dir)
}

/// A new, empty report folder in `runs`; its path.
fn reserve_folder(runs: &Path) -> Result<PathBuf, String> {
    let parent = runs_folder(runs, true).map_err(|e| format!("{}: {e}", runs.display()))?;
    Ok(tempfile::Builder::new()
        .prefix("dsp-quality-")
        .tempdir_in(parent)
        .map_err(|e| format!("Could not reserve a DSP quality report folder: {e}"))?
        .keep())
}

fn reports(runs: &Path, module: &str) -> Result<Vec<DspQualityReport>, String> {
    let entries = match runs_folder(runs, false).and_then(fs::read_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{}: {e}", runs.display())),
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

fn run(
    root: &Path,
    runs: &Path,
    module: &str,
    progress: Channel<RigProgress>,
) -> Result<DspQualityRun, String> {
    let folder = reserve_folder(runs)?;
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

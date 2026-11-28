//! Run a target fixture in its own emulator and publish the artifact folder.
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use super::{REPORT_LIMIT, require_directory, runs_directory, valid_module_id};

// The CLI bounds its own work first, so it can close its daemon and write the report.
const TIME_LIMIT: Duration = Duration::from_secs(16 * 60);
const DIAGNOSTIC_LIMIT: u64 = 8 * 1024;

#[derive(Serialize)]
pub struct DspTargetFixtureRun {
    folder: PathBuf,
    outcome: &'static str,
    detail: Option<String>,
}

#[tauri::command]
pub async fn dsp_target_fixture_run(
    module: String,
    device: String,
) -> Result<DspTargetFixtureRun, String> {
    if !valid_module_id(&module) {
        return Err("Choose a lowercase module ID in author/name form.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let registry = device_profile::Registry::load().map_err(|e| e.to_string())?;
        if !registry
            .devices()
            .iter()
            .any(|profile| profile.short == device && profile.acceptance.is_some())
        {
            return Err(format!("No acceptance fixture device named {device}."));
        }
        let root = digi_control::runtime_patch::find_root(None)?;
        let root = fs::canonicalize(&root).map_err(|e| format!("{}: {e}", root.display()))?;
        run(&root, &module, &device)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn run(root: &Path, module: &str, device: &str) -> Result<DspTargetFixtureRun, String> {
    let runs = runs_directory(root, true).map_err(|e| format!("Could not open out/runs: {e}"))?;
    let reservation = tempfile::Builder::new()
        .prefix("dsp-target-")
        .tempdir_in(runs)
        .map_err(|e| format!("Could not reserve a target fixture folder: {e}"))?;
    let log_path = reservation.path().join("fixture.log");
    let log = File::create_new(&log_path).map_err(|e| format!("{}: {e}", log_path.display()))?;
    let stderr = log
        .try_clone()
        .map_err(|e| format!("{}: {e}", log_path.display()))?;
    let parent = reservation.keep();
    // The CLI exclusively creates its output directory. The parent also keeps the tool log.
    let folder = parent.join("fixture");
    let mut child = Command::new("node")
        .args([
            "tools/devtools/wb.mjs",
            "module",
            "fixture-test",
            module,
            "--device",
            device,
            "--out",
        ])
        .arg(&folder)
        .args(["--format", "json", "--progress"])
        .current_dir(root)
        .env("DIGI_REPO_ROOT", root)
        .env_remove("DIGI_WB_MISE")
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(stderr)
        .spawn()
        .map_err(|e| {
            format!(
                "Could not start the target fixture. Launch Workbench with mise run workbench. {e}"
            )
        })?;

    let deadline = Instant::now() + TIME_LIMIT;
    let exit = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            result => {
                stop(&mut child);
                let reason = match result {
                    Err(e) => format!("Could not wait for the target fixture: {e}"),
                    _ => format!(
                        "Target fixture exceeded {} minutes.",
                        TIME_LIMIT.as_secs() / 60
                    ),
                };
                return Err(format!("{reason} See {}.", log_path.display()));
            }
        }
    };
    let (outcome, detail) = fixture_outcome(&parent, &folder, module, device, exit.code())
        .map_err(|reason| {
            let diagnostic = log_tail(&log_path).unwrap_or_default();
            format!(
                "Target fixture exited with {exit}. {reason}\nLog: {}\n{diagnostic}",
                log_path.display()
            )
        })?;
    Ok(DspTargetFixtureRun {
        folder,
        outcome,
        detail,
    })
}

fn stop(child: &mut Child) {
    #[cfg(target_os = "macos")]
    {
        // Node handles SIGTERM and releases the detached fixture it owns.
        let pid = child.id() as libc::pid_t;
        if unsafe { libc::kill(pid, libc::SIGTERM) } == 0 {
            let deadline = Instant::now() + Duration::from_secs(30);
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                    Err(_) => break,
                }
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn fixture_outcome(
    parent: &Path,
    folder: &Path,
    module: &str,
    device: &str,
    exit: Option<i32>,
) -> Result<(&'static str, Option<String>), String> {
    let path = folder.join("target-test.json");
    let read = || -> io::Result<Vec<u8>> {
        require_directory(parent)?;
        require_directory(folder)?;
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.is_file() || fs::canonicalize(&path)? != path {
            return Err(io::Error::other("expected a regular target fixture report"));
        }
        let mut bytes = Vec::new();
        File::open(&path)?
            .take(REPORT_LIMIT + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > REPORT_LIMIT {
            return Err(io::Error::other("file exceeds the report size limit"));
        }
        Ok(bytes)
    };
    let report: Value =
        serde_json::from_slice(&read().map_err(|e| format!("target-test.json: {e}"))?)
            .map_err(|e| format!("target-test.json: {e}"))?;
    if report["schema"] != "dk.target-test/1"
        || report["module"] != module
        || report["target"]["device"] != device
    {
        return Err(format!(
            "target-test.json is not a fixture report for {module} on {device}."
        ));
    }
    match (exit, report["outcome"].as_str()) {
        (Some(0), Some("pass")) => Ok(("pass", None)),
        (Some(1), Some("fail")) => {
            let detail = report["error"]
                .as_str()
                .or_else(|| report["restoration"]["error"].as_str())
                .or_else(|| {
                    report["steps"]
                        .as_array()?
                        .iter()
                        .find_map(|step| step["error"].as_str())
                })
                .map(|detail| detail.chars().take(2000).collect());
            Ok(("fail", detail))
        }
        _ => Err("target-test.json outcome disagrees with the fixture exit status.".into()),
    }
}

fn log_tail(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(DIAGNOSTIC_LIMIT)))?;
    let mut bytes = Vec::new();
    file.take(DIAGNOSTIC_LIMIT).read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).trim().to_owned())
}

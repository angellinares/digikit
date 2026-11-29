//! Tauri commands over the shared prepared-fixture core (`dsp-fixture`).
use dsp_fixture::{FixtureInfo, FixturePhase, Fixtures, ReleaseInfo, RunInfo};
use serde_json::Value;
use tauri::{State, ipc::Response};

use crate::firmware::body;

async fn blocking<T: Send + 'static>(
    state: State<'_, Fixtures>,
    op: impl FnOnce(Fixtures) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let fixtures = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || op(fixtures))
        .await
        .map_err(|e| e.to_string())?
}

/// A header read raw: the values are plain ASCII words, never URI-encoded.
fn header(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .ok_or_else(|| format!("Missing the {name} header."))
}

#[tauri::command]
pub async fn dsp_fixture_prepare(
    state: State<'_, Fixtures>,
    module: String,
    device: String,
    project_flow: Option<bool>,
) -> Result<FixtureInfo, String> {
    blocking(state, move |f| {
        f.prepare(module, device, project_flow.unwrap_or(false))
    })
    .await
}

/// Reserve an `out/runs/dsp-target-*` folder for a run on a USB device; the publish commands take the returned run.
#[tauri::command]
pub async fn dsp_run_reserve(
    state: State<'_, Fixtures>,
    module: String,
    device: String,
) -> Result<RunInfo, String> {
    blocking(state, move |f| f.reserve_run(module, device)).await
}

/// Open a finished run's report folder (`out/runs/dsp-target-*`) in the file manager; the folder is resolved natively from the run name.
#[tauri::command]
pub async fn dsp_run_open_folder(
    app: tauri::AppHandle,
    state: State<'_, Fixtures>,
    run: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let folder = blocking(state, move |f| f.run_folder(&run)).await?;
    app.opener()
        .open_path(folder.display().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn dsp_fixture_open(
    state: State<'_, Fixtures>,
    run: String,
    phase: FixturePhase,
) -> Result<(), String> {
    blocking(state, move |f| f.open(&run, phase)).await
}

#[tauri::command]
pub async fn dsp_fixture_rpc(
    state: State<'_, Fixtures>,
    run: String,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    blocking(state, move |f| f.rpc(&run, &method, params)).await
}

#[tauri::command]
pub async fn dsp_fixture_capture_start(
    state: State<'_, Fixtures>,
    run: String,
) -> Result<u64, String> {
    blocking(state, move |f| f.capture_start(&run)).await
}

#[tauri::command]
pub async fn dsp_fixture_capture_finish(
    state: State<'_, Fixtures>,
    run: String,
    id: u64,
    cancel: bool,
) -> Result<Response, String> {
    blocking(state, move |f| f.capture_finish(&run, id, cancel))
        .await
        .map(Response::new)
}

/// The take is the raw body (interleaved stereo f32le, 48 kHz); headers `x-run`, `x-name`, `x-rate`.
#[tauri::command]
pub async fn dsp_fixture_publish_take(
    state: State<'_, Fixtures>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let (run, name, rate) = (
        header(&request, "x-run")?,
        header(&request, "x-name")?,
        header(&request, "x-rate")?,
    );
    let pcm = body(&request)?;
    blocking(state, move |f| f.publish_take(&run, &name, &rate, &pcm)).await
}

/// The JSON report is the raw body; header `x-run`.
#[tauri::command]
pub async fn dsp_fixture_publish_report(
    state: State<'_, Fixtures>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let run = header(&request, "x-run")?;
    let data = body(&request)?;
    blocking(state, move |f| f.publish_report(&run, &data)).await
}

/// Write the open phase's screen as `failure.oled` in the run's folder.
#[tauri::command]
pub async fn dsp_fixture_publish_screen(
    state: State<'_, Fixtures>,
    run: String,
) -> Result<String, String> {
    blocking(state, move |f| f.publish_screen(&run)).await
}

#[tauri::command]
pub async fn dsp_fixture_close(state: State<'_, Fixtures>, run: String) -> Result<(), String> {
    blocking(state, move |f| f.close(&run)).await
}

#[tauri::command]
pub async fn dsp_fixture_release(
    state: State<'_, Fixtures>,
    run: String,
) -> Result<ReleaseInfo, String> {
    blocking(state, move |f| f.release(&run)).await
}

/// Check declarative sound checks on named takes (no run needed, so a USB capture works too). The raw body is the JSON
/// `{"checks": [..], "takes": {name: {"rate": 48000, "pcm_b64": ".."}}}` of `dsp_fixture::check_takes_json`; the reply is one
/// `{pass, evidence, error}` per check.
#[tauri::command]
pub async fn dsp_check_takes(request: tauri::ipc::Request<'_>) -> Result<Value, String> {
    let data = body(&request)?;
    tauri::async_runtime::spawn_blocking(move || {
        let request: Value =
            serde_json::from_slice(&data).map_err(|e| format!("check request: {e}"))?;
        dsp_fixture::check_takes_json(&request)
    })
    .await
    .map_err(|e| e.to_string())?
}

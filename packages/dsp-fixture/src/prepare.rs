//! Resolve a module and device into a reserved fixture: firmware, ready snapshot, module port and the run folder.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use digi_control::runtime_patch;
use digi_coupled::AudioOptions;
use patchkit::fixture_card::uses_sample_pool;
use patchkit::module::{LibrarySource, Module, ModuleKind, library_with};
use patchkit::services::service_carrier;

use crate::card::read_stock;
use crate::checkout::{runs_directory, valid_module_id};
use crate::fixture::Fixture;
use crate::scenario::{scenario_probe, target_scenarios};
use crate::slot::Slot;
use crate::spec::{FixtureInfo, FixtureKind, Spec};

/// The service the project flow of a target test needs (`service` of `services/project`).
const PROJECT_SERVICE: &str = "project";

impl Fixture {
    pub(crate) fn prepare(
        root: Option<&Path>,
        module: String,
        device: String,
        project_flow: bool,
    ) -> Result<Self, String> {
        if !valid_module_id(&module) {
            return Err("Choose a lowercase module ID in author/name form.".into());
        }
        if !cfg!(feature = "sharc") {
            return Err(
                "Prepared fixtures require a build with coupled DSP audio (feature sharc).".into(),
            );
        }
        // The emulator loads each device's DSP core from a library (`sharc_peer::dsp_core::core_lib_var`).
        let var = format!("DIGI_SHARC_CORE_LIB_{}", device.to_ascii_uppercase());
        if !std::env::var_os(&var).is_some_and(|path| Path::new(&path).is_file()) {
            return Err(format!(
                "{var} does not name a DSP core library: build it with `uv run python -m tools.devtools.verify_build cores --device {device}` and set {var}."
            ));
        }
        let root = runtime_patch::find_root(root)?;
        let root = fs::canonicalize(&root).map_err(|e| format!("{}: {e}", root.display()))?;
        let registry = device_profile::Registry::load().map_err(|e| e.to_string())?;
        let profile = registry
            .devices()
            .iter()
            .find(|profile| profile.short == device)
            .ok_or_else(|| format!("Unknown fixture device {device}."))?;
        let acceptance = profile
            .acceptance
            .as_ref()
            .ok_or_else(|| format!("No acceptance fixture device named {device}."))?;
        let firmware = profile
            .firmwares
            .iter()
            .find(|firmware| firmware.version == acceptance.firmware)
            .ok_or_else(|| {
                format!(
                    "No stock firmware profile for {device} {}.",
                    acceptance.firmware
                )
            })?;
        let filename = firmware.filename.as_deref().ok_or_else(|| {
            format!(
                "No stock firmware filename for {device} {}.",
                acceptance.firmware
            )
        })?;
        let firmware_dir = std::env::var_os("DIGI_FIRMWARE_DIR").filter(|dir| !dir.is_empty());
        let stock = root
            .join(
                firmware_dir
                    .as_deref()
                    .unwrap_or_else(|| std::ffi::OsStr::new("firmware")),
            )
            .join(filename);
        read_stock(&stock, &firmware.sha256)?;

        let ready_dir = acceptance
            .ready_dir
            .as_ref()
            .ok_or_else(|| format!("{device} has no ready snapshot (no ready_dir)."))?;
        let ready = root.join(ready_dir);
        let audio = AudioOptions {
            // The ready set names its DSP image file so on every device (not a device branch).
            image: ready.join("digi-audio-dn2-image.bin"),
            state: ready.join("digi-audio-m5.snap.dsp"),
            snapshot: ready.join("digi-audio-m5.snap"),
            automatic: true,
            expected_syx: Some(stock.clone()),
            ..Default::default()
        };
        for file in [
            &audio.image,
            &audio.state,
            &audio.snapshot,
            &ready.join("cold-idle.dsp"),
        ] {
            if !file.is_file() {
                return Err(format!(
                    "Missing {}. Run mise run emu:ready -- {device}.",
                    file.display()
                ));
            }
        }

        let lib = library_with(&root, &LibrarySource::default(), false, Some(&[]))
            .map_err(|e| e.to_string())?;
        let candidate = lib
            .get(&module)
            .ok_or_else(|| format!("Unknown module {module}."))?;
        let kind = match candidate.manifest.module.kind {
            ModuleKind::Machine => FixtureKind::Machine,
            ModuleKind::Fx => FixtureKind::Fx,
            _ => return Err("Target fixtures support machines and effects.".into()),
        };
        let port = format!("{device}-{}", acceptance.firmware);
        if !candidate.manifest.module.ports.contains(&port) {
            return Err(format!(
                "{module} has no port for {device} {}.",
                acceptance.firmware
            ));
        }
        let sample_pool = uses_sample_pool(candidate).map_err(|e| e.to_string())?;
        let send_script = if kind == FixtureKind::Fx {
            authored_script(candidate)?
        } else {
            None
        };
        let probe = scenario_probe(send_script.as_deref())?;
        // The project flow needs the project service, which a module of the library brings in.
        let project_carrier = project_flow
            .then(|| service_carrier(&root, &device, PROJECT_SERVICE).map_err(|e| e.to_string()))
            .transpose()?;

        let folder = reserve_folder(&root)?;
        let run = folder
            .file_name()
            .expect("fixture folder name")
            .to_string_lossy()
            .into_owned();
        Ok(Self {
            info: FixtureInfo {
                run,
                folder,
                kind,
                os: acceptance.firmware.clone(),
                sample_pool,
                probe: probe.clone(),
                send_script,
                project_carrier: project_carrier.clone(),
            },
            spec: Arc::new(Spec {
                root,
                module,
                device,
                version: acceptance.firmware.clone(),
                kind,
                sample_pool,
                project_carrier,
                probe,
                stock,
                stock_sha: firmware.sha256.clone(),
                audio,
            }),
            phase: Slot::Closed,
            next_capture: 1,
            next_token: 1,
        })
    }
}

pub(crate) fn reserve_folder(root: &Path) -> Result<PathBuf, String> {
    let runs = runs_directory(root, true).map_err(|e| format!("Could not open out/runs: {e}"))?;
    Ok(tempfile::Builder::new()
        .prefix("dsp-target-")
        .tempdir_in(runs)
        .map_err(|e| format!("Could not reserve a target fixture folder: {e}"))?
        .keep())
}

fn authored_script(module: &Module) -> Result<Option<String>, String> {
    let mut scenarios = target_scenarios(&module.dir.join("tests/target"))?;
    if scenarios.len() > 1 {
        return Err(
            "The prepared fixture needs at most one target scenario under tests/target.".into(),
        );
    }
    Ok(scenarios.pop().map(|scenario| scenario.into_text()))
}

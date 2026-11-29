use std::{
    fs, io,
    path::{Path, PathBuf},
};

use device_profile::{DeviceProfile, Registry};
use patchkit::module::{LibrarySource, ModuleKind, library_with};
use serde::Deserialize;
use sharc_native::GenCore;
use sharc_peer::dsp_core::core_for_device;

pub(crate) const LISTENING_CONFIG: &str = "tests/listening.toml";

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Listening {
    rig_device: Option<String>,
    #[serde(default)]
    preview: Preview,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(default)]
pub(crate) struct Preview {
    pub(crate) device: Option<String>,
    pub(crate) scene: String,
    pub(crate) repeat: u8,
    pub(crate) params_f32: Vec<f32>,
    pub(crate) send_amount: u8,
    pub(crate) route: Route,
}

#[derive(Clone, Copy, Deserialize, Default, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Route {
    #[default]
    Send,
    Master,
}

impl Default for Preview {
    fn default() -> Self {
        Self {
            device: None,
            scene: "send/percussion".into(),
            repeat: 1,
            params_f32: Vec::new(),
            send_amount: 127,
            route: Route::Send,
        }
    }
}

#[derive(Deserialize)]
struct Builds {
    object: Vec<Object>,
}

#[derive(Deserialize)]
struct Object {
    place: String,
    #[serde(default)]
    sources: Vec<PathBuf>,
    #[serde(default)]
    devices: Vec<String>,
}

#[derive(Deserialize)]
struct Gallery {
    #[serde(default)]
    effects: Vec<GalleryEffect>,
}

#[derive(Deserialize)]
struct GalleryEffect {
    #[serde(default)]
    knobs: Vec<KnobRange>,
}

#[derive(Deserialize)]
struct KnobRange {
    min: f32,
    max: f32,
    #[serde(default)]
    default: f32,
}

/// Source module with an offline SHARC rig suite.
pub struct QualityModule {
    root: PathBuf,
    dir: PathBuf,
    id: String,
    kind: ModuleKind,
    prefix: String,
    devices: Vec<String>,
    config: Listening,
    listening_error: Option<String>,
    objects: Builds,
}

impl QualityModule {
    /// Resolve a source module with authored rig cases in the module library.
    pub fn find(root: &Path, id: &str) -> Result<Option<Self>, String> {
        let library = library_with(root, &LibrarySource::default(), false, Some(&[]))
            .map_err(|e| e.to_string())?;
        let Some(module) = library.get(id) else {
            return Ok(None);
        };
        let kind = module.manifest.module.kind;
        let prefix = match kind {
            ModuleKind::Fx => match module.manifest.fxs.first() {
                Some(fx) => fx.dsp_prefix().0,
                None => return Ok(None),
            },
            ModuleKind::Machine if !module.manifest.machines.is_empty() => String::new(),
            _ => return Ok(None),
        };
        let config_path = module.dir.join(LISTENING_CONFIG);
        let config = match fs::read_to_string(&config_path) {
            Ok(raw) => toml::from_str(&raw).map_err(|e| format!("{}: {e}", config_path.display())),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Listening::default()),
            Err(e) => Err(format!("{}: {e}", config_path.display())),
        };
        let (config, listening_error) = match config {
            Ok(config) => (config, None),
            Err(error) => (Listening::default(), Some(error)),
        };
        let registry = Registry::load().map_err(|e| e.to_string())?;
        let devices = rig_profiles(&registry)
            .filter(|profile| module.manifest.module.builds_for(&profile.short))
            .map(|profile| profile.short.clone())
            .collect();
        let manifest = module.dir.join("module.toml");
        let objects = toml::from_str(&read(&manifest)?)
            .map_err(|e| format!("{}: {e}", manifest.display()))?;
        Ok(Some(Self {
            root: root.to_path_buf(),
            dir: module.dir.clone(),
            id: id.into(),
            kind,
            prefix,
            config,
            listening_error,
            devices,
            objects,
        }))
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn is_machine(&self) -> bool {
        self.kind == ModuleKind::Machine
    }

    pub(crate) fn devices(&self) -> &[String] {
        &self.devices
    }

    pub(crate) fn check_core(&self) -> Result<(&str, &'static GenCore), String> {
        self.first_core(self.config.rig_device.as_deref())
    }

    pub(crate) fn preview_core(&self) -> Result<(&str, &'static GenCore), String> {
        if let Some(error) = &self.listening_error {
            return Err(error.clone());
        }
        if let Some(device) = self.preview().device.as_deref() {
            if !self.devices.iter().any(|candidate| candidate == device) {
                return Err(format!("{} has no rig preview for {device}.", self.id));
            }
            return Ok((device, core(device)?));
        }
        self.first_core(None)
    }

    fn first_core<'a>(
        &'a self,
        preferred: Option<&'a str>,
    ) -> Result<(&'a str, &'static GenCore), String> {
        if let Some(device) = preferred {
            if !self.devices.iter().any(|candidate| candidate == device) {
                return Err(format!("{} has no rig profile for {device}.", self.id));
            }
        }
        let devices = preferred.into_iter().chain(
            self.devices
                .iter()
                .map(String::as_str)
                .filter(|&d| Some(d) != preferred),
        );
        let mut errors = Vec::new();
        for device in devices {
            match core(device) {
                Ok(core) => return Ok((device, core)),
                Err(error) => errors.push(error),
            }
        }
        if errors.is_empty() {
            return Err(format!("{} has no supported rig profiles.", self.id));
        }
        Err(errors.join("\n"))
    }

    pub(crate) fn preview(&self) -> &Preview {
        &self.config.preview
    }

    pub(crate) fn process(&self) -> String {
        format!("_{}_process", self.prefix)
    }
    pub(crate) fn desc(&self) -> String {
        format!("_{}_desc", self.prefix)
    }

    pub(crate) fn preview_params(&self) -> Result<Vec<f32>, String> {
        if !self.preview().params_f32.is_empty() {
            return Ok(self.preview().params_f32.clone());
        }
        Ok(self.knobs()?.into_iter().map(|knob| knob.default).collect())
    }

    pub(crate) fn knob_ranges(&self) -> Result<Vec<[f32; 2]>, String> {
        Ok(self
            .knobs()?
            .into_iter()
            .map(|knob| [knob.min, knob.max])
            .collect())
    }

    fn knobs(&self) -> Result<Vec<KnobRange>, String> {
        let path = self.dir.join("build/gen/gallery.json");
        let gallery: Gallery =
            serde_json::from_str(&read(&path)?).map_err(|e| format!("{}: {e}", path.display()))?;
        let Some(effect) = gallery.effects.into_iter().next() else {
            return Ok(Vec::new());
        };
        if effect
            .knobs
            .iter()
            .any(|knob| !knob.min.is_finite() || !knob.max.is_finite() || !knob.default.is_finite())
        {
            return Err(format!("{}: FX knob ranges must be finite", path.display()));
        }
        Ok(effect.knobs)
    }

    pub(crate) fn sources(&self, device: &str) -> Result<Vec<PathBuf>, String> {
        let mut sources = Vec::new();
        for object in &self.objects.object {
            if !object.place.starts_with("dsp.")
                || (!object.devices.is_empty() && !object.devices.iter().any(|d| d == device))
            {
                continue;
            }
            for path in &object.sources {
                let full = self.dir.join(path);
                if path.extension().is_some_and(|ext| ext == "s") && !sources.contains(&full) {
                    sources.push(full);
                }
            }
        }
        if sources.is_empty() {
            return Err(format!(
                "{} has no DSP assembly sources for {device}.",
                self.id
            ));
        }
        Ok(sources)
    }

    pub(crate) fn case_files(&self) -> Result<Vec<PathBuf>, String> {
        let dir = self.dir.join("tests/rig");
        let entries = fs::read_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let mut files = Vec::new();
        for entry in entries {
            let path = entry.map_err(|e| format!("{}: {e}", dir.display()))?.path();
            if path.extension().is_some_and(|ext| ext == "toml") && path.is_file() {
                files.push(path);
            }
        }
        files.sort();
        Ok(files)
    }
}

fn rig_profiles(registry: &Registry) -> impl Iterator<Item = &DeviceProfile> {
    registry.devices().iter().filter(|profile| {
        profile.acceptance.as_ref().is_some_and(|acceptance| {
            registry
                .dsp_for(&profile.short, &acceptance.firmware)
                .is_some()
        })
    })
}

pub(crate) fn core(device: &str) -> Result<&'static GenCore, String> {
    let registry = Registry::load().map_err(|e| e.to_string())?;
    let firmware = registry
        .devices()
        .iter()
        .find(|profile| profile.short == device)
        .and_then(|profile| profile.acceptance.as_ref())
        .ok_or_else(|| format!("No acceptance firmware is configured for {device}."))?;
    let dsp = registry
        .dsp_for(device, &firmware.firmware)
        .ok_or_else(|| format!("No DSP profile for {device} {}.", firmware.firmware))?;
    core_for_device(device, &dsp.image)
}

pub(crate) fn read(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
}

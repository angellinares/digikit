//! Authored machine entry points, generated knob declarations and the DSP frame layout.

use crate::source::read;
use patchkit::module::{AllocTable, EntryDef, IdRef, ModuleInfo, ModuleKind, UsesByDevice};
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Layout {
    Track,
    Slot,
}

#[derive(Deserialize)]
pub(crate) struct Frame {
    base: u32,
    stride: u32,
    #[serde(default)]
    group: u32,
    #[serde(default)]
    gap: u32,
}

impl Frame {
    pub(crate) fn index(&self, voice: u32, knob: u32) -> u32 {
        self.base
            + self.stride * voice
            + knob
            + knob.checked_div(self.group).unwrap_or(0) * self.gap
    }
}

pub(crate) struct Param {
    pub(crate) id: String,
    pub(crate) knob: u32,
    pub(crate) lo: u32,
    pub(crate) hi: u32,
    pub(crate) default: u32,
    pub(crate) stock: bool,
    pub(crate) latched_word: Option<u32>,
}

impl Param {
    pub(crate) fn mid(&self) -> u32 {
        u32::midpoint(self.lo, self.hi) & !0xff
    }
}

pub(crate) struct MachineSpec {
    pub(crate) module: String,
    pub(crate) device: String,
    pub(crate) dir: PathBuf,
    pub(crate) layout: Layout,
    pub(crate) sources: Vec<PathBuf>,
    pub(crate) entry: String,
    pub(crate) machine_type: u32,
    pub(crate) params: Vec<Param>,
    pub(crate) frame: Frame,
    pub(crate) note_on: Option<String>,
    pub(crate) desc: Option<String>,
    pub(crate) fixtures: Vec<String>,
    pub(crate) sample_records: Option<String>,
}

#[derive(Deserialize)]
struct Manifest {
    module: ModuleInfo,
    #[serde(default)]
    machine: Vec<IdRef>,
    #[serde(default)]
    entry: Vec<EntryDef>,
    #[serde(default)]
    object: Vec<Object>,
    #[serde(default)]
    targets: HashMap<String, String>,
    #[serde(default)]
    uses: UsesByDevice,
    #[serde(default)]
    conformance: Conformance,
}

#[derive(Deserialize)]
struct Object {
    devices: Option<Vec<String>>,
    #[serde(default)]
    sources: Vec<PathBuf>,
}

#[derive(Default, Deserialize)]
struct Conformance {
    #[serde(default)]
    fixtures: Vec<String>,
    sample_records: Option<String>,
}

#[derive(Deserialize)]
struct Gallery {
    #[serde(default)]
    machines: Vec<GalleryMachine>,
    #[serde(default)]
    params: HashMap<String, Vec<GalleryParam>>,
}

#[derive(Deserialize)]
struct GalleryMachine {
    id: String,
    #[serde(default)]
    devices: HashMap<String, GalleryDevice>,
}

#[derive(Deserialize)]
struct GalleryDevice {
    #[serde(default)]
    knobs: Vec<Option<GalleryKnob>>,
}

#[derive(Deserialize)]
struct GalleryKnob {
    param: Option<String>,
    stock: Option<u32>,
}

#[derive(Deserialize)]
struct GalleryParam {
    id: String,
    min: u32,
    max: u32,
    default: u32,
    latched_word: Option<u32>,
}

#[derive(Deserialize)]
struct DeviceDoc {
    device: Option<DeviceId>,
    adapter: Option<Adapter>,
    modules: Option<Modules>,
}

#[derive(Deserialize)]
struct DeviceId {
    short: String,
}

#[derive(Deserialize)]
struct Adapter {
    machine: Option<MachineAdapter>,
}

#[derive(Deserialize)]
struct MachineAdapter {
    voice_unit: Layout,
}

#[derive(Deserialize)]
struct Modules {
    frame: Option<Frame>,
}

impl MachineSpec {
    /// Return no spec when this module has no machine DSP for the selected device.
    pub(crate) fn load(
        root: &Path,
        dir: &Path,
        module: &str,
        device: &str,
    ) -> Result<Option<Self>, String> {
        if module.starts_with("core/") {
            return Ok(None);
        }
        let dir = root.join(dir);
        let path = dir.join("module.toml");
        let manifest: Manifest = toml::from_str(&read(&path)?)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        let (base, which) = module
            .split_once('#')
            .map_or((module, None), |(base, which)| (base, Some(which)));
        let machine_index = which.map_or(Ok(0), |id| {
            manifest
                .machine
                .iter()
                .position(|machine| machine.id == id)
                .ok_or_else(|| format!("{module}: the module declares no machine {id}"))
        })?;
        if !manifest.module.builds_for(device) {
            return Ok(None);
        }
        let machine = manifest
            .machine
            .get(machine_index)
            .filter(|_| manifest.module.kind == ModuleKind::Machine);
        let (entry, note_on, desc, literal, machine_id) = if let Some(machine) = machine {
            let (prefix, _) = machine.dsp_prefix();
            (
                format!("_{prefix}_render"),
                Some(format!("_{prefix}_note_on")),
                Some(format!("_{prefix}_desc")),
                None,
                Some(machine.id.as_str()),
            )
        } else if let Some((entry, pc)) = manifest.entry.iter().find_map(|entry| {
            (entry.registry == "voices")
                .then(|| entry.fields.get("pc")?.as_str().map(|pc| (entry, pc)))
                .flatten()
        }) {
            (pc.to_owned(), None, None, entry.fields.get("type"), None)
        } else {
            return Ok(None);
        };
        let sources = manifest
            .object
            .iter()
            .filter(|object| {
                object
                    .devices
                    .as_ref()
                    .is_none_or(|devices| devices.iter().any(|id| id == device))
            })
            .flat_map(|object| &object.sources)
            .filter(|source| {
                source.extension().is_some_and(|ext| ext == "s")
                    && source.iter().any(|component| component == "dsp")
            })
            .map(|source| dir.join(source))
            .collect::<Vec<_>>();
        if sources.is_empty() {
            return Ok(None);
        }

        let (layout, frame) = device_layout(root, device)?;
        let machine_type = machine_type(root, base, device, &manifest, machine_id, literal)?;
        let params = machine_params(&dir, module, device, &manifest, machine_index)?;
        Ok(Some(Self {
            module: module.into(),
            device: device.into(),
            dir,
            layout,
            sources,
            entry,
            machine_type,
            params,
            frame,
            note_on,
            desc,
            fixtures: manifest.conformance.fixtures,
            sample_records: manifest.conformance.sample_records,
        }))
    }
}

fn machine_type(
    root: &Path,
    module: &str,
    device: &str,
    manifest: &Manifest,
    machine: Option<&str>,
    literal: Option<&toml::Value>,
) -> Result<u32, String> {
    if let Some(value) = literal.and_then(toml::Value::as_integer) {
        return u32::try_from(value).map_err(|_| format!("{module}: invalid machine type {value}"));
    }
    let literal = literal.and_then(toml::Value::as_str);
    if let Some(text) = literal {
        let (digits, radix) = text
            .strip_prefix("0x")
            .map_or((text, 10), |digits| (digits, 16));
        if let Ok(number) = u32::from_str_radix(digits, radix) {
            return Ok(number);
        }
    }
    let id = literal
        .and_then(|entry| entry.split('.').nth(1))
        .or(machine)
        .unwrap_or("undefined");
    let key = format!("{module}:{id}");
    let path = root.join("runtime/platform/rows/types.toml");
    let table =
        AllocTable::parse(&read(&path)?).map_err(|error| format!("{}: {error}", path.display()))?;
    let found = table.devices.get(device).and_then(|types| {
        types
            .alloc
            .get(&key)
            .copied()
            .or(types.dynamic_first.filter(|_| manifest.module.dynamic))
    });
    found
        .and_then(|number| u32::try_from(number).ok())
        .ok_or_else(|| {
            format!(
                "{module}: no machine type for {key} in {} [{device}]",
                path.display()
            )
        })
}

fn machine_params(
    dir: &Path,
    module: &str,
    device: &str,
    manifest: &Manifest,
    index: usize,
) -> Result<Vec<Param>, String> {
    let path = dir.join("build/gen/gallery.json");
    let gallery: Gallery = serde_json::from_str(&read(&path)?)
        .map_err(|error| format!("{}: {error}", path.display()))?;
    let params = gallery
        .params
        .get(device)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let wanted = manifest
        .targets
        .keys()
        .chain(&manifest.module.ports)
        .any(|port| port.split('-').next() == Some(device))
        || manifest.object.iter().any(|object| {
            object
                .devices
                .as_ref()
                .is_some_and(|ids| ids.iter().any(|id| id == device))
        });
    if !manifest.machine.is_empty() && wanted {
        for machine in &gallery.machines {
            let problem = if !machine.devices.contains_key(device) {
                Some("is not listed")
            } else if params.is_empty() && manifest.uses.for_device(device).param_rows != 0 {
                Some("has no parameter")
            } else {
                None
            };
            if let Some(problem) = problem {
                return Err(format!(
                    "{module}: {device}: machine {} {problem} in {}; run `mise run module:check {module}`",
                    machine.id,
                    path.display()
                ));
            }
        }
    }
    Ok(gallery
        .machines
        .get(index)
        .and_then(|machine| machine.devices.get(device))
        .into_iter()
        .flat_map(|machine| machine.knobs.iter().enumerate())
        .filter_map(|(knob, value)| {
            let value = value.as_ref()?;
            let knob = knob as u32;
            let declared = value.param.as_ref().and_then(|id| {
                // Match the generated knob list by id. Its array position is the DSP knob index.
                params.iter().rev().find(|p| p.id == *id)
            });
            if let Some(p) = declared {
                Some(Param {
                    id: p.id.clone(),
                    knob,
                    lo: p.min,
                    hi: p.max,
                    default: p.default,
                    stock: false,
                    latched_word: p.latched_word,
                })
            } else if value.stock == Some(0xca) {
                // The stock SAMPLE tune row consumed by the rig.
                Some(Param {
                    id: "tune".into(),
                    knob,
                    lo: 0,
                    hi: 0x7f00,
                    default: 0x4000,
                    stock: true,
                    latched_word: None,
                })
            } else {
                None
            }
        })
        .collect())
}

fn device_layout(root: &Path, device: &str) -> Result<(Layout, Frame), String> {
    let dir = root.join("devices");
    let paths = fs::read_dir(&dir).map_err(|error| format!("{}: {error}", dir.display()))?;
    for path in paths {
        let path = path.map_err(|error| error.to_string())?.path();
        if path.extension().is_none_or(|ext| ext != "toml") || !path.is_file() {
            continue;
        }
        let doc: DeviceDoc = toml::from_str(&read(&path)?)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        if !doc.device.is_some_and(|id| id.short == device) {
            continue;
        }
        let layout = doc.adapter.and_then(|adapter| adapter.machine);
        let frame = doc.modules.and_then(|modules| modules.frame);
        return match (layout, frame) {
            (Some(layout), Some(frame)) => Ok((layout.voice_unit, frame)),
            _ => Err(format!("{}: missing SHARC machine layout", path.display())),
        };
    }
    Err(format!("no device file for {device}"))
}

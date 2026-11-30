//! The emulator environment the app sets for itself at startup, so a plain `tauri dev` gets the same setup as the launcher: the
//! core libraries (`<run dir>/cores.json`), peer audio, and the fast tiers of `config/emulator.json` (tools/emulator/emulator_config.py
//! `resolve`). An explicitly set variable always wins, including an empty one.
use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

#[cfg(test)]
mod tests;

/// Environment variable of each region list and its key in a firmware's table entry.
const LISTS: [(&str, &str); 3] = [
    ("SHARC_FAST_REGIONS", "fast_regions"),
    ("SHARC_BLOCKTRANS", "blocktrans"),
    ("SHARC_FAST_FALLBACK_REGIONS", "fallback_regions"),
];
const FALLBACK: &str = "SHARC_FAST_FALLBACK_REGIONS";
const CONTEXT: &str = "workbench";

/// The defaults the app sets for variables the environment leaves unset.
pub struct EmulatorEnv {
    defaults: Vec<(String, String)>,
    cores: usize,
}

impl EmulatorEnv {
    /// The defaults for a run folder and checkout, read from the files and the device registry.
    pub fn load(run_dir: Option<&Path>, checkout: Option<&Path>) -> Self {
        let cores = run_dir
            .and_then(|dir| std::fs::read_to_string(dir.join("cores.json")).ok())
            .map(|text| cores_in(&text))
            .unwrap_or_default();
        let mut defaults = cores.clone();
        defaults.push(("DIGI_EMU_PEER_AUDIO".into(), "1".into()));
        let config = checkout
            .and_then(|root| std::fs::read_to_string(root.join("config/emulator.json")).ok())
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        if let Some(config) = config {
            let slots = device_slots();
            defaults.extend(tiers(&config, &slots, &|name| std::env::var(name).ok()));
        }
        Self {
            defaults,
            cores: cores.len(),
        }
    }

    /// Set every default whose variable the process environment does not set, and print the startup line.
    pub fn apply(&self) {
        for (name, value) in &self.defaults {
            if std::env::var_os(name).is_none() {
                // SAFETY: called at the start of `main`, before any other thread exists.
                unsafe { std::env::set_var(name, value) };
            }
        }
        let value = |name: &str| std::env::var(name).ok();
        let peer = value("DIGI_EMU_PEER_AUDIO").unwrap_or_default();
        let auto = value("SHARC_FAST_AUTO").map_or("-".to_string(), |v| format!("'{v}'"));
        let mut line = format!(
            "emulator env: cores={} peer_audio={peer} tiers: SHARC_FAST_AUTO={auto}",
            self.cores
        );
        for (name, _) in &self.defaults {
            if LISTS.iter().any(|(list, _)| name.starts_with(list)) {
                let len = value(name).map_or(0, |v| v.chars().count());
                line.push_str(&format!(" then {name}={len} chars"));
            }
        }
        eprintln!("{line}");
    }
}

/// The (stock firmware SHA-256, variable suffix) of each device with a DSP. The core of a device reads the lists with its
/// suffix (`sharc-peer` `env_suffix`): DT2 `_2`, the others none.
fn device_slots() -> Vec<(String, &'static str)> {
    if !cfg!(feature = "sharc") {
        return Vec::new();
    }
    let Ok(registry) = device_profile::Registry::load() else {
        return Vec::new();
    };
    registry
        .devices()
        .iter()
        .filter(|d| d.capabilities.as_ref().is_some_and(|c| c.dsp != "none"))
        .filter_map(|d| {
            let version = &d.acceptance.as_ref()?.firmware;
            let sha = d
                .firmwares
                .iter()
                .find(|f| &f.version == version)?
                .sha256
                .clone();
            Some((sha, slot_suffix(&d.short)))
        })
        .collect()
}

/// The slot suffix of a device's per-core variables, from the DSP core loader (`dsp_core::env_suffix`). A build
/// without the DSP core has no slots to fill.
#[cfg(feature = "sharc")]
fn slot_suffix(device: &str) -> &'static str {
    digi_coupled::dsp_core::env_suffix(device)
}

#[cfg(not(feature = "sharc"))]
fn slot_suffix(_device: &str) -> &'static str {
    ""
}

/// The core library variables of a `cores.json` text; nothing when it is not an object of strings.
fn cores_in(text: &str) -> Vec<(String, String)> {
    serde_json::from_str::<BTreeMap<String, String>>(text)
        .map(|map| map.into_iter().collect())
        .unwrap_or_default()
}

/// The tier defaults (`emulator_config.resolve`): for each slot the lists of its firmware's entry, then the `workbench` context
/// values. `get` reads the environment. A variable already set is left out.
fn tiers(
    config: &Value,
    slots: &[(String, &str)],
    get: &dyn Fn(&str) -> Option<String>,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let off = get("DIGI_EMU_FAST").as_deref() == Some("0");
    for (sha, slot) in slots {
        if off {
            break;
        }
        let entry = config.get(sha).filter(|_| !sha.starts_with('_'));
        for (name, key) in LISTS {
            let full = format!("{name}{slot}");
            if get(&full).is_some() {
                continue;
            }
            if name == FALLBACK
                && (get(&format!("SHARC_FAST_REGIONS{slot}")).is_some()
                    || get("SHARC_FAST_AUTO").is_some())
            {
                continue;
            }
            if let Some(value) = entry
                .and_then(|e| e.get(key))
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            {
                out.push((full, value.to_string()));
            }
        }
    }
    if let Some(defaults) = config["_contexts"][CONTEXT].as_object() {
        // `when: generic-core` needs a generic core, which the app never runs.
        if !defaults.contains_key("when") {
            for (name, value) in defaults {
                if let Some(value) = value.as_str().filter(|_| get(name).is_none()) {
                    out.push((name.clone(), value.to_string()));
                }
            }
        }
    }
    out
}

//! Authored target scenarios of a module (`tests/target/*.toml`).
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Path;

use serde::Serialize;

#[derive(Serialize)]
pub struct TargetScenario {
    name: String,
    text: String,
}

impl TargetScenario {
    pub(crate) fn into_text(self) -> String {
        self.text
    }
}

/// The probe machine that plays the dry take of a machine-less fixture: `test/sine`, which ends after 2 s.
const DEFAULT_PROBE: &str = "test/sine";
/// The probe of a scenario that declares a `[stimulus]` and names no `machine`: the same sine, which holds as long as the note.
const SUSTAINED_PROBE: &str = "test/sine-hold";

/// The probe machine a scenario asks for: its `[stimulus] machine`, else the sustained sine when it has a `[stimulus]`, else the default.
pub(crate) fn scenario_probe(script: Option<&str>) -> Result<String, String> {
    let Some(script) = script else {
        return Ok(DEFAULT_PROBE.into());
    };
    let value: toml::Table = script
        .parse()
        .map_err(|e| format!("The target scenario is not valid TOML: {e}"))?;
    let Some(stimulus) = value.get("stimulus") else {
        return Ok(DEFAULT_PROBE.into());
    };
    match stimulus.get("machine") {
        None => Ok(SUSTAINED_PROBE.into()),
        Some(toml::Value::String(id)) if crate::checkout::valid_module_id(id) => Ok(id.clone()),
        Some(_) => Err("The stimulus machine must be a module ID in author/name form.".into()),
    }
}

pub fn target_scenarios(dir: &Path) -> Result<Vec<TargetScenario>, String> {
    const SCRIPT_LIMIT: u64 = 64 * 1024;
    const SCRIPT_COUNT: usize = 32;
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("{}: {error}", dir.display())),
    };
    let read = move || -> io::Result<Vec<TargetScenario>> {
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
            scenarios.push(TargetScenario {
                name: entry.file_name().to_string_lossy().into_owned(),
                text,
            });
        }
        scenarios.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(scenarios)
    };
    read().map_err(|error| format!("{}: {error}", dir.display()))
}

#[cfg(test)]
mod tests {
    use super::scenario_probe;

    #[test]
    fn a_scenario_without_a_stimulus_keeps_the_default_probe() {
        assert_eq!(scenario_probe(None).unwrap(), "test/sine");
        assert_eq!(scenario_probe(Some("version = 1")).unwrap(), "test/sine");
    }

    #[test]
    fn a_stimulus_selects_the_sustained_probe_unless_it_names_one() {
        assert_eq!(
            scenario_probe(Some("[stimulus]\nnote = 60")).unwrap(),
            "test/sine-hold"
        );
        assert_eq!(
            scenario_probe(Some("[stimulus]\nmachine = \"test/other\"")).unwrap(),
            "test/other"
        );
        assert!(scenario_probe(Some("[stimulus]\nmachine = 3")).is_err());
    }
}

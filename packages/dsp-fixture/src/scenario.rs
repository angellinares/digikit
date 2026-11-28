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

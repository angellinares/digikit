//! What a library lists of a module from its manifest alone: id, version, type, the devices it is for and what it needs. No object is
//! read, nothing is packed or compiled, so a listing of every module in the repository (or of imported packages) is cheap.
//!
//! The needs are those a manifest declares: the `[[service_import]]` tables (service and least version). The services a module calls
//! through the SDK are known only from its built `.dkm` (`NEEDS` of the header table), so the install checks them after the compile.

use crate::error::*;
use crate::module::{ModuleInfo, ModuleKind, ServiceImport};
use serde::{Deserialize, Serialize};

/// A service the manifest asks for and the least version it accepts (`major.minor.patch`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct NeedSummary {
    pub service: String,
    pub min_version: String,
}

/// One module as a listing shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ManifestSummary {
    pub id: String,
    pub version: String,
    #[serde(rename = "type")]
    pub kind: ModuleKind,
    /// `[module] ports`: the devices (`<id>-<firmware>` is device `<id>`) the module is for; empty means any device.
    pub ports: Vec<String>,
    pub needs: Vec<NeedSummary>,
    /// `[module] requires`: the platform modules (ids such as `core/usb-bulk`) the firmware image must carry for the module to load.
    pub requires: Vec<String>,
    /// A module that is loaded at run time from the card (a `.dkm` or `.dks`), not one that is patched in.
    pub runtime: bool,
}

#[derive(Deserialize)]
struct Head {
    module: ModuleInfo,
    #[serde(default, rename = "service_import")]
    service_imports: Vec<ServiceImport>,
}

impl ManifestSummary {
    pub fn of_parts(info: &ModuleInfo, imports: &[ServiceImport]) -> Self {
        Self {
            id: info.id.clone(),
            version: info.version.clone(),
            kind: info.kind,
            ports: info.ports.clone(),
            needs: imports
                .iter()
                .map(|i| NeedSummary {
                    service: i.service.clone(),
                    min_version: i.min_version.clone(),
                })
                .collect(),
            requires: info.requires.clone(),
            runtime: info.is_runtime(),
        }
    }

    /// The summary of the text of a `module.toml`.
    pub fn of_text(text: &str) -> Result<Self> {
        let head: Head = toml::from_str(text)?;
        Ok(Self::of_parts(&head.module, &head.service_imports))
    }
}

#[cfg(test)]
mod tests;

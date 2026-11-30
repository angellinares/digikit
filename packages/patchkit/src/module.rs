//! Module manifests (`module.toml`) and the library of modules found under `modules/`.

use crate::dko::Dko;
use crate::error::*;
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Deserialize)]
pub struct Manifest {
    #[serde(skip)]
    pub sample_tracks: Option<crate::typed::SampleTracksDef>,
    pub module: ModuleInfo,
    #[serde(default)]
    pub targets: BTreeMap<String, String>,
    #[serde(default)]
    pub object: Vec<ObjectRef>,
    /// The external object paired with the resident runtime, when the manifest declares one.
    pub system_package: Option<SystemPackageRef>,
    /// Resolution rules for `tools/patchkit/port_resolve.py`; patchkit does not read them.
    #[serde(default)]
    pub anchor_rule: Vec<toml::Value>,
    #[serde(default)]
    pub op: Vec<Op>,
    /// `[[slot]]`: pointer slots (a zero data word each) that `op = "stub"` sites load. Each is an entry of the image's one table `dkrt_info_table` (name hash and
    /// the address of its word; `prim::build_info_table`).
    #[serde(default)]
    pub slot: Vec<SlotDef>,
    /// `[[info]]`: data tables of this module that a service reads through `dkc_info`. Each is an entry of `dkrt_info_table`, with the address of `symbol`.
    #[serde(default)]
    pub info: Vec<InfoDef>,
    #[serde(default)]
    pub claim: Vec<Claim>,
    /// `[[repack]]`: container sections of a read-only role that this module unpacks before they are used, so that patchkit may store them packed
    /// (`[container] repack` of the device file allows it per device).
    #[serde(default)]
    pub repack: Vec<RepackDef>,
    /// P1: sections copied from the user's image (and extended) at apply time.
    #[serde(default)]
    pub section: Vec<SectionDef>,
    /// P2: registries this module declares (a framework) ...
    #[serde(default)]
    pub registry: Vec<RegistryDef>,
    /// ... and entries it adds to registries (a content module).
    #[serde(default)]
    pub entry: Vec<EntryDef>,
    /// Typed sections (`crate::typed`), filled at load from the descriptor records of the objects (`crate::desc`);
    /// `typed::lower` turns them into `entry` rows per device.
    #[serde(skip)]
    pub machine: Vec<crate::typed::MachineDef>,
    #[serde(skip)]
    pub param: Vec<crate::typed::ParamDef>,
    #[serde(skip)]
    pub page: Vec<crate::typed::PageDef>,
    #[serde(skip)]
    pub native_page: Vec<crate::typed::NativePageDef>,
    #[serde(skip)]
    pub voice: Vec<crate::typed::VoiceDef>,
    /// `[[machine]] id = "..."`: the machines the module declares in init (`dk_module_ctx_add_machine`); the id is all the manifest says of one. Their keys go in the
    /// `.dkm` keys table (`dkneeds::keys`).
    #[serde(default, rename = "machine")]
    pub machines: Vec<IdRef>,
    /// `[[fx]] id = "..."`: the same for effects (`dk_module_ctx_add_fx`).
    #[serde(default, rename = "fx")]
    pub fxs: Vec<IdRef>,
    /// `[[record]] kind = "lfo_shape", id = "ramp"`: a record of a generic kind (`[records.kinds]` `generic = true`) that `init` emits with `dk_record_add`. Its key is
    /// `hash24(<module id>:<id>) << 8`, like a machine key; `patchkit gen` writes it as `DK_KEY_<ID>` in `build/gen/module_ids.h` and `init` writes that constant as the
    /// first word of the record's body. The keys go in the KEYS entry of the header table, where the boot planner checks that the kind has an owner and that no other module has the key.
    #[serde(default, rename = "record")]
    pub records: Vec<RecordKey>,
    /// A service outside sdk/sdk.toml declares its exported functions as `[[export]]`. Any service can declare a resident query. Their hashes and entry offsets go in `EXPORTS`.
    #[serde(default, rename = "export")]
    pub exports: Vec<ExportDef>,
    /// A consumer declares the provider and minimum version of each locally defined service API it links.
    #[serde(default, rename = "service_import")]
    pub service_imports: Vec<ServiceImport>,
    /// `[[hook]] name = "cf.menu.hook.settings_list.tail"`, `entry = "my_handler"`: the hook sites a service module takes and the global function of the object
    /// that handles each. Their name hashes and entry offsets go in the `HOOKS` entry of the header table; the port file gives each a trampoline.
    #[serde(default, rename = "hook")]
    pub hooks: Vec<ServiceHook>,
    /// `[[patch]] name = "cf.machine.patch.list_alloc"`: a patch site of the port file (plain bytes of 1, 2 or 4, as a table pointer or a bound) that a service module writes
    /// at load with a value its `start` computes (`patches = [..]` of `service!`) and restores at unload. The name hash goes in a `HOOKS` item with the patch entry.
    #[serde(default, rename = "patch")]
    pub patches: Vec<ServicePatch>,
    /// `[[fill]] slot = "frametype"`, `entry = "mf_frametype"`: a pointer slot of an image adapter (`[[slot]]` of its module.toml) that a service module fills with the address
    /// of a global function of the object when it is loaded (the loader finds the slot word by the hash of the name in the image's info table).
    #[serde(default, rename = "fill")]
    pub fills: Vec<ServiceFill>,
    /// `[[service.resource]]` and `[[service.record]]`: the capacities and record kinds a service declares. Parsed and validated, not packed yet (RC3).
    #[serde(default)]
    pub service: crate::service_decl::ServiceDecl,
    /// `[uses.dt2]`, `[uses.dn2]`: registry rows the module takes on each device (the keys table's three counts). Per device because the runtime
    /// builds different rows per device (DT2 has no page rows).
    #[serde(default)]
    pub uses: UsesByDevice,
    /// Removed forms (`[[param]]`, `[[page]]`, `[[voice]]`): kept only to refuse them with a clear error.
    #[serde(default, rename = "param")]
    param_old: Option<toml::Value>,
    #[serde(default, rename = "page")]
    page_old: Option<toml::Value>,
    #[serde(default, rename = "voice")]
    voice_old: Option<toml::Value>,
    /// `[[gen]]`: files `patchkit gen` writes from device data (`crate::devgen`).
    #[serde(default, rename = "gen")]
    pub gens: Vec<GenDef>,
    /// Set by `typed::lower`.
    #[serde(skip)]
    pub lowered: bool,
}

impl Manifest {
    /// Checks independent of objects, allocation tables, device models and firmware.
    fn validate_header(&self) -> Result<()> {
        if self.module.category == "core" && self.module.role.is_none() {
            return Err(err!(
                "{}: a core module needs `role = \"runtime\" | \"installer\" | \"adapter\" | \"app\"` in [module]",
                self.module.id
            ));
        }
        self.provided_service()?;
        for device in self.uses.0.keys() {
            if crate::devdata::by_short(device).is_none() {
                return Err(err!(
                    "{}: [uses.{device}] names an unknown device",
                    self.module.id
                ));
            }
        }
        if !self.service.is_empty() {
            if self.module.role != Some(ModuleRole::Service) {
                return Err(err!(
                    "{}: [[service.resource]] and [[service.record]] belong to a module with `role = \"service\"`",
                    self.module.id
                ));
            }
            self.service
                .validate(&self.module.id, &crate::devdata::has_profile_key)?;
        }
        for r in &self.repack {
            let who = &self.module.id;
            if r.role.is_empty() || r.role.len() > 255 {
                return Err(err!("{who}: [[repack]] role must be 1 to 255 bytes"));
            }
            if r.sha256.len() != 64 || !r.sha256.bytes().all(|c| c.is_ascii_hexdigit()) {
                return Err(err!("{who}: [[repack]] sha256 must be 64 hex digits"));
            }
            if [r.dest, r.stage_end, r.len]
                .iter()
                .any(|n| *n > u32::MAX as u64)
            {
                return Err(err!(
                    "{who}: [[repack]] dest, stage_end and len must fit 32 bits (the patch record stores them as words)"
                ));
            }
            if r.stage_end < r.dest {
                return Err(err!("{who}: [[repack]] stage_end is below dest"));
            }
        }
        for (table, ids) in [("machine", &self.machines), ("fx", &self.fxs)] {
            let mut seen = std::collections::BTreeSet::new();
            for r in ids {
                let ok = !r.id.is_empty()
                    && r.id.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_'
                    });
                if !ok {
                    return Err(err!(
                        "[[{table}]] id {:?}: use lowercase ascii letters, digits, `-` and `_`",
                        r.id
                    ));
                }
                if !seen.insert(r.id.as_str()) {
                    return Err(err!("[[{table}]] id {:?} is declared twice", r.id));
                }
                if let Some(d) = &r.dsp {
                    let ok = !d.is_empty()
                        && d.bytes()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_');
                    if !ok {
                        return Err(err!(
                            "[[{table}]] id {:?}: dsp {d:?}: use lowercase ascii letters, digits and `_`",
                            r.id
                        ));
                    }
                }
            }
        }
        let mut seen = std::collections::BTreeSet::new();
        for r in &self.records {
            let ok = !r.id.is_empty()
                && r.id.bytes().all(|c| {
                    c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_'
                });
            if !ok {
                return Err(err!(
                    "[[record]] id {:?}: use lowercase ascii letters, digits, `-` and `_`",
                    r.id
                ));
            }
            // the generated constants `DK_KEY_<ID>` of the records are one list
            if !seen.insert(r.id.as_str()) {
                return Err(err!("[[record]] id {:?} is declared twice", r.id));
            }
        }
        for (name, old) in [
            ("param", &self.param_old),
            ("page", &self.page_old),
            ("voice", &self.voice_old),
        ] {
            if old.is_some() {
                return Err(err!(
                    "[[{name}]] is no longer read: declare machines and effects with `dk_module_ctx_add_machine` / `dk_module_ctx_add_fx` in init and list their ids as [[machine]] / [[fx]] in module.toml"
                ));
            }
        }
        Ok(())
    }

    /// Turn each reservation (`[[entry]] ... count = EXPR`) into its entries: `<id>0 ..= <id>(n-1)` for each device the entry names, in
    /// place, with n from the device file's `[limits]`. The count is device data; the manifest holds one line for a block of rows.
    /// `[[object]] requires`: sets `devices` of each such object to the devices whose `[capabilities]` match (`devices/*.toml`), so the pack,
    /// the apply and the checks that read `devices` need no second rule. An object with both `devices` and `requires` is refused, and so is a
    /// requirement that no device has (an empty `devices` would mean every device).
    pub fn resolve_object_requires(&mut self) -> Result<()> {
        for o in &mut self.object {
            let Some(req) = o.requires.clone() else {
                continue;
            };
            if !o.devices.is_empty() {
                return Err(err!(
                    "{}: object {} has both `devices` and `requires`: use one",
                    self.module.id,
                    o.path
                ));
            }
            if let Some(dsp) = &req.dsp
                && !["sharc", "peer", "none"].contains(&dsp.as_str())
            {
                return Err(err!(
                    "{}: object {}: requires dsp = {dsp:?} is not one of sharc, peer, none",
                    self.module.id,
                    o.path
                ));
            }
            o.devices = crate::devdata::all()
                .iter()
                .filter(|d| req.matches(&d.identity.capabilities))
                .map(|d| d.short.clone())
                .collect();
            if o.devices.is_empty() {
                return Err(err!(
                    "{}: object {}: no device matches its `requires`",
                    self.module.id,
                    o.path
                ));
            }
        }
        Ok(())
    }

    fn expand_reservations(&mut self) -> Result<()> {
        struct Limits<'a>(&'a crate::devdata::DeviceInfo);
        impl crate::expr::Env for Limits<'_> {
            fn symbol(&self, name: &str) -> Option<i64> {
                self.0.limit_of(name).map(|v| v as i64)
            }
            fn field(&self, _: &str) -> Option<i64> {
                None
            }
            fn image(&self, _: &str, _: i64, _: u8) -> Result<i64> {
                Err(err!("a reservation count reads device limits only"))
            }
        }
        if self.entry.iter().all(|e| e.count.is_none()) {
            return Ok(());
        }
        let who = self.module.id.clone();
        let mut out = Vec::with_capacity(self.entry.len());
        for e in std::mem::take(&mut self.entry) {
            let Some(count) = &e.count else {
                out.push(e);
                continue;
            };
            if e.devices.is_empty() {
                return Err(err!(
                    "{who}: reservation {}.{} names no devices (its count is a device limit)",
                    e.registry,
                    e.id
                ));
            }
            for dev in &e.devices {
                let info = crate::devdata::by_short(dev).ok_or_else(|| {
                    err!(
                        "{who}: reservation {}.{}: unknown device {dev}",
                        e.registry,
                        e.id
                    )
                })?;
                let n = crate::expr::eval_str(&count.text(), &Limits(info)).map_err(|x| {
                    err!("{who}: reservation {}.{} on {dev}: {x}", e.registry, e.id)
                })?;
                if n < 0 {
                    return Err(err!(
                        "{who}: reservation {}.{} on {dev}: count {n} is negative",
                        e.registry,
                        e.id
                    ));
                }
                for k in 0..n {
                    out.push(EntryDef {
                        registry: e.registry.clone(),
                        id: format!("{}{k}", e.id),
                        devices: vec![dev.clone()],
                        count: None,
                        fields: e.fields.clone(),
                    });
                }
            }
        }
        self.entry = out;
        Ok(())
    }

    /// What a `role = "service"` module provides (`None` for any other role). SDK services keep their generated exports.
    pub fn provided_service(&self) -> Result<Option<crate::dkm::Provided>> {
        let id = &self.module.id;
        if self.module.role != Some(ModuleRole::Service) {
            if self.module.service.is_some()
                || self.module.callback_order.is_some()
                || !self.exports.is_empty()
                || !self.hooks.is_empty()
                || !self.patches.is_empty()
                || !self.fills.is_empty()
            {
                return Err(err!(
                    "{id}: `service` or `callback_order` in [module], [[export]], [[hook]], [[patch]] and [[fill]] belong to a module with `role = \"service\"`"
                ));
            }
            return Ok(None);
        }
        let Some(service) = &self.module.service else {
            return Err(err!(
                "{id}: a module with `role = \"service\"` needs `service = \"NAME\"` in [module]"
            ));
        };
        let sdk_service = crate::sdkgen::provider_services().contains(service);
        if !sdk_service && !local_service_name(service) {
            return Err(err!(
                "{id}: service {service:?} must be an unreserved service name"
            ));
        }
        // The runtime's find and Transfer name a provider by its file stem: `services/<service>.dks`, and the stem is the id's leaf.
        let leaf = id.rsplit('/').next().unwrap_or(id);
        if leaf.len() > 50 {
            return Err(err!(
                "{id}: the id's last part is {} bytes: a service file name is at most 50 (`services/<name>.dks` and its NUL must fit the 64 bytes of a selection path)",
                leaf.len()
            ));
        }
        if leaf != service {
            return Err(err!(
                "{id}: the id's last part {leaf:?} must equal the provided service {service:?} (the file is `{service}.dks`: the runtime finds a provider by its file name)"
            ));
        }
        let query_name = dkrt_sdk::RESIDENT_QUERY_ENTRY;
        let query_count = self.exports.iter().filter(|e| e.name == query_name).count();
        if query_count > 1 {
            return Err(err!("{id}: the service declares {query_name} twice"));
        }
        let mut exports = if sdk_service {
            if let Some(e) = self.exports.iter().find(|e| e.name != query_name) {
                return Err(err!(
                    "{id}: [[export]] {:?} is not read: the exports of a service file are the `provided = true` imports of its service in sdk/sdk.toml",
                    e.name
                ));
            }
            crate::sdkgen::provided_exports(service)
        } else {
            if self.exports.is_empty() {
                return Err(err!(
                    "{id}: a service outside sdk/sdk.toml needs at least one [[export]]"
                ));
            }
            let mut local = vec![];
            for e in self.exports.iter().filter(|e| e.name != query_name) {
                validate_local_import(id, &e.name)?;
                local.push(e.name.clone());
            }
            local
        };
        if query_count != 0 {
            exports.push(query_name.into());
        }
        let mut hooks: Vec<(String, String, Vec<String>)> = vec![];
        for h in &self.hooks {
            if h.name.is_empty() || h.entry.is_empty() {
                return Err(err!(
                    "{id}: [[hook]] needs a `name` and an `entry`, both not empty"
                ));
            }
            if h.optional && (!h.devices.is_empty() || h.when.is_some()) {
                return Err(err!(
                    "{id}: [[hook]] {:?} is `optional` (it installs where the port has its site) and takes no `devices` or `when`",
                    h.name
                ));
            }
            let devices =
                entry_devices(&format!("{id}: [[hook]] {:?}", h.name), &h.devices, &h.when)?;
            // one name may be declared once for each of disjoint devices (an entry without `devices` is for every device)
            if hooks.iter().any(|(n, _, d)| {
                *n == h.name
                    && (d.is_empty() || devices.is_empty() || d.iter().any(|x| devices.contains(x)))
            }) {
                return Err(err!(
                    "{id}: [[hook]] {:?} is declared twice for a common device (one name has one entry for each device, `devices` apart)",
                    h.name
                ));
            }
            for d in &devices {
                if crate::devdata::by_short(d).is_none() {
                    return Err(err!(
                        "{id}: [[hook]] {:?}: device {d:?} is not one of {}",
                        h.name,
                        crate::devdata::short_list()
                    ));
                }
            }
            hooks.push((h.name.clone(), h.entry.clone(), devices));
        }
        let mut patches: Vec<(String, Vec<String>)> = vec![];
        for h in &self.patches {
            if h.name.is_empty() {
                return Err(err!("{id}: [[patch]] needs a `name`, not empty"));
            }
            let devices = entry_devices(
                &format!("{id}: [[patch]] {:?}", h.name),
                &h.devices,
                &h.when,
            )?;
            if patches.iter().any(|(n, d)| {
                *n == h.name
                    && (d.is_empty() || devices.is_empty() || d.iter().any(|x| devices.contains(x)))
            }) {
                return Err(err!(
                    "{id}: [[patch]] {:?} is declared twice for a common device",
                    h.name
                ));
            }
            if hooks.iter().any(|(n, _, _)| *n == h.name) {
                return Err(err!(
                    "{id}: [[patch]] {:?} is also a [[hook]] (a name is one or the other)",
                    h.name
                ));
            }
            for d in &devices {
                if crate::devdata::by_short(d).is_none() {
                    return Err(err!(
                        "{id}: [[patch]] {:?}: device {d:?} is not one of {}",
                        h.name,
                        crate::devdata::short_list()
                    ));
                }
            }
            patches.push((h.name.clone(), devices));
        }
        // per device, the file's patches stay within what the loader keeps from `init` to the install
        for dev in std::iter::once(None)
            .chain(crate::devdata::all().iter().map(|d| Some(d.short.as_str())))
        {
            let n = patches
                .iter()
                .filter(|(_, d)| d.is_empty() || dev.is_some_and(|x| d.iter().any(|y| y == x)))
                .count();
            if n > dkneeds::SERVICE_PATCHES_MAX as usize {
                return Err(err!(
                    "{id}: {n} [[patch]] entries, over the {} a service file may take",
                    dkneeds::SERVICE_PATCHES_MAX
                ));
            }
        }
        let mut fills: Vec<(String, String, Vec<String>)> = vec![];
        let mut dsp_fills: Vec<crate::dkm::DspFill> = vec![];
        for f in &self.fills {
            if f.slot.is_empty() || f.entry.is_empty() {
                return Err(err!(
                    "{id}: [[fill]] needs a `slot` and an `entry`, both not empty"
                ));
            }
            if fills.iter().any(|(n, _, _)| *n == f.slot) {
                return Err(err!("{id}: [[fill]] {:?} is declared twice", f.slot));
            }
            let devices =
                entry_devices(&format!("{id}: [[fill]] {:?}", f.slot), &f.devices, &f.when)?;
            for d in &devices {
                if crate::devdata::by_short(d).is_none() {
                    return Err(err!(
                        "{id}: [[fill]] {:?}: device {d:?} is not one of {}",
                        f.slot,
                        crate::devdata::short_list()
                    ));
                }
            }
            match f.space.as_deref() {
                None | Some("cf") => fills.push((f.slot.clone(), f.entry.clone(), devices)),
                Some("dsp") => {
                    let names = crate::sdkgen::dsp_slot_names();
                    if !names.contains(&f.slot) {
                        return Err(err!(
                            "{id}: [[fill]] {:?} has space \"dsp\", but `[dsp.slots]` of sdk/sdk.toml has no such slot ({})",
                            f.slot,
                            names.join(", ")
                        ));
                    }
                    dsp_fills.push(crate::dkm::DspFill {
                        slot: f.slot.clone(),
                        entry: f.entry.clone(),
                        devices,
                        offset: None,
                    });
                }
                Some(s) => {
                    return Err(err!(
                        "{id}: [[fill]] {:?}: space {s:?} is not \"cf\" or \"dsp\"",
                        f.slot
                    ));
                }
            }
        }
        if fills.len() + dsp_fills.len() > dkneeds::SLOTS_MAX as usize {
            return Err(err!(
                "{id}: {} [[fill]] entries, over the {} a service file fills",
                fills.len() + dsp_fills.len(),
                dkneeds::SLOTS_MAX
            ));
        }
        Ok(Some(crate::dkm::Provided {
            service: service.clone(),
            callback_order: self.module.callback_order,
            exports,
            hooks,
            optional_hooks: self
                .hooks
                .iter()
                .filter(|h| h.optional)
                .map(|h| h.name.clone())
                .collect(),
            patches,
            fills,
            dsp_fills,
        }))
    }
}

/// The module's provided service for `pack` (see [`Manifest::provided_service`]).
pub fn service_of(m: &Module) -> Result<Option<crate::dkm::Provided>> {
    m.manifest.provided_service()
}

/// An entry of `[[export]]`: the name of an exported function.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ExportDef {
    pub name: String,
}

/// The API of a service outside the SDK, declared in a consumer's manifest.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceImport {
    pub service: String,
    pub min_version: String,
    pub names: Vec<String>,
}

pub(crate) fn local_service_name(service: &str) -> bool {
    !service.is_empty()
        && service.len() <= 50
        && service
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        && !crate::sdkgen::reserved_service(service)
}

pub(crate) fn validate_local_import(id: &str, name: &str) -> Result<()> {
    if name.len() >= crate::dkm::IMPORT_LEN
        || !name
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || crate::sdkgen::reserved_service_import(name)
    {
        return Err(err!(
            "{id}: service API symbol {name:?} must be an unreserved C identifier of at most {} bytes",
            crate::dkm::IMPORT_LEN - 1
        ));
    }
    Ok(())
}

/// The devices an entry of a service manifest is for: its `devices`, or the devices its capability filter `when` names (`devdata::devices_with`); not both. Empty: every device.
pub fn entry_devices(
    what: &str,
    devices: &[String],
    when: &Option<BTreeMap<String, String>>,
) -> Result<Vec<String>> {
    let Some(w) = when else {
        return Ok(devices.to_vec());
    };
    if !devices.is_empty() {
        return Err(err!(
            "{what}: `devices` and `when` are two filters: give one"
        ));
    }
    let mut it = w.iter();
    match (it.next(), it.next()) {
        (Some((k, v)), None) => crate::devdata::devices_with(k, v).map_err(|e| err!("{what}: {e}")),
        _ => Err(err!(
            "{what}: `when` takes one `capability = \"word\"` pair"
        )),
    }
}

/// An entry of `[[fill]]` of a service: the pointer slot of an image adapter and the global function of the object whose address the installer writes in it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ServiceFill {
    pub slot: String,
    /// A global function of the ColdFire object, or with `space = "dsp"` a global text symbol of the DSP object.
    pub entry: String,
    /// `"cf"` (default), or `"dsp"` for a slot declared with `space = "dsp"`: the entry is then a pc in the file's DSP section.
    #[serde(default)]
    pub space: Option<String>,
    /// The devices the fill is for (`dt2`, `dn2`); empty: every device. Needed when the slot is limited to some devices (`devices` of its `[[slot]]`).
    #[serde(default)]
    pub devices: Vec<String>,
    /// A capability filter, `when = { sample_pool = "ddr" }`: the fill is for the devices whose `[capabilities]` key has the word. Not with `devices`.
    #[serde(default)]
    pub when: Option<BTreeMap<String, String>>,
}

/// An entry of `[[hook]]` of a service: the hook of the port files (`ports/`) and the global function of the object that handles it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ServiceHook {
    pub name: String,
    pub entry: String,
    /// The devices the hook is for (`dt2`, `dn2`); empty: every device that declares it. `service!` lists the hooks of each device the same way
    /// (`hooks_dt2`, `hooks_dn2`, `hooks`), and `patchkit service-check` compares the two per device.
    #[serde(default)]
    pub devices: Vec<String>,
    /// A capability filter as for a fill. Not with `devices`.
    #[serde(default)]
    pub when: Option<BTreeMap<String, String>>,
    /// The hook is for a firmware that has it: it installs on a device exactly when that device's port declares the hook and its site. Without it a port that lacks
    /// the site is an error (`patchkit service-check`). Not with `devices` or `when`.
    #[serde(default)]
    pub optional: bool,
}

/// An entry of `[[patch]]` of a service: the patch site of the port files (`ports/`); the bytes are the service's own, given in `init`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ServicePatch {
    pub name: String,
    /// The devices the patch is for (short names of `devices/*.toml`); empty: every device that declares it. `service!` lists the patches of each device the same way.
    #[serde(default)]
    pub devices: Vec<String>,
    /// A capability filter as for a fill. Not with `devices`.
    #[serde(default)]
    pub when: Option<BTreeMap<String, String>>,
}

/// An entry of `[[record]]`: the kind by its lower-case name (`dkneeds::KIND_NAMES`) and the local id of one record of it (the key derives from the module id and this id).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RecordKey {
    pub kind: String,
    pub id: String,
}

/// An entry of `[[machine]]` or `[[fx]]`: the id and an optional DSP symbol prefix (any other key is refused).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct IdRef {
    pub id: String,
    /// The prefix of the DSP entry symbols (`_<prefix>_render`, ...) when it is not the id: for DSP code that exists already. It never changes the id,
    /// which the keys hash and `module_ids.h` names its constant from.
    #[serde(default)]
    pub dsp: Option<String>,
}

impl IdRef {
    /// The prefix of this entry's DSP symbols and where it came from: `dsp` of module.toml, else the id with `-` as `_`.
    pub fn dsp_prefix(&self) -> (String, &'static str) {
        match &self.dsp {
            Some(p) => (p.clone(), "`dsp` of its [[machine]]/[[fx]] in module.toml"),
            None => (self.id.replace('-', "_"), "its id"),
        }
    }
}

/// `[uses.<device>]`: one table per device (short names as in `devices/*.toml`); a module has only the tables of the devices it builds for.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(transparent)]
pub struct UsesByDevice(BTreeMap<String, Uses>);

impl UsesByDevice {
    /// The counts for this device; all 0 when the module has no table for it.
    pub fn for_device(&self, device: &str) -> Uses {
        self.0.get(device).copied().unwrap_or_default()
    }
}

/// One device's registry rows a module takes, all default 0.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Uses {
    #[serde(default)]
    pub machine_rows: u16,
    #[serde(default)]
    pub param_rows: u16,
    #[serde(default)]
    pub page_rows: u16,
    /// Payload bytes of the record block `init` commits (the `module_commit` event's `records_size`): the keys table's `record_bytes`.
    #[serde(default)]
    pub record_bytes: u16,
    /// DSP instructions per block of one voice of the module's machines, the worst steady block `module:check` measured (the keys table's `DSP_COST_VOICE`).
    #[serde(default)]
    pub dsp_cost_voice: u32,
    /// DSP instructions per block of the module's effects, summed (the keys table's `DSP_COST_FX`).
    #[serde(default)]
    pub dsp_cost_fx: u32,
}

/// One generated file of device data: `kind` is `gas-dkdv` (the runtime's device object `dkrt_dev`, one file per device) or `gas-dkdv-offsets` (its field offsets, one file), `gas` (a ColdFire assembler
/// include, `.equ` lines, one file per device), `sharc` (a SHARC+ include, `#define` lines, one file per device) `sharc-adapter` (the `ADM_*` defines of `[adapter.machine]`, one file per device), `gas-sample-pool` or `sharc-sample-pool` (the `SP_*` numbers of `[adapter.sample_pool]` for ColdFire and SHARC+ assembly, one file per device). `path` is relative
/// to the module; `{dev}` stands for the device's short name in a per-device path. `uses` lists the constant names the module reads; a trailing `*` matches a numbered
/// family (`FX_VALUE_*`). It is required for `gas` and `sharc`, and refused for the other kinds.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GenDef {
    pub kind: String,
    pub path: String,
    #[serde(default)]
    pub uses: Vec<String>,
}

/// A number or an expression (`crate::expr`) written either as a TOML integer or as a string.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum ExprSrc {
    Int(i64),
    Text(String),
}

impl ExprSrc {
    pub fn text(&self) -> String {
        match self {
            ExprSrc::Int(i) => i.to_string(),
            ExprSrc::Text(t) => t.clone(),
        }
    }
}

/// P1. `[[section]] name, region, from = { anchor, offset, len, expect_sha256 }, append = { registry, row }`.
/// The section's bytes are copied from the user's image when the patch is applied (firmware is never stored in the
/// repository), one row per entry of the registry is appended, and the section is placed in `region`. The symbol
/// `<name>` is its address and `<name>.size` its length in bytes.
#[derive(Clone, Debug, Deserialize)]
pub struct SectionDef {
    pub name: String,
    pub region: String,
    #[serde(default)]
    pub devices: Vec<String>,
    /// Alignment of the placed section in bytes (default 4).
    #[serde(default)]
    pub align: Option<u64>,
    pub from: SectionFrom,
    #[serde(default)]
    pub append: Option<SectionAppend>,
    #[serde(default)]
    pub edit: Option<SectionEdit>,
}

/// Rewrites of the copied bytes, one per entry of a registry: an entry names the copied row (`at`) and new values for
/// some of its words (a module changes a stock row of a framework's table).
#[derive(Clone, Debug, Deserialize)]
pub struct SectionEdit {
    pub registry: String,
    /// Byte offset of the edited row in the copied bytes (expression; the entry's fields are `$name`).
    pub at: ExprSrc,
    pub fields: Vec<SectionEditField>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SectionEditField {
    /// Byte offset in the row.
    pub offset: u64,
    /// The new value; `u8:EXPR` and `u16:EXPR` as in `append.row`.
    pub value: ExprSrc,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SectionFrom {
    pub anchor: String,
    #[serde(default)]
    pub offset: i64,
    /// Bytes to copy (expression, static: anchors and image reads only). Default: the rest of the anchor.
    #[serde(default)]
    pub len: Option<ExprSrc>,
    /// sha256 of the copied bytes, needed when the range reaches outside the anchor.
    #[serde(default)]
    pub expect_sha256: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SectionAppend {
    pub registry: String,
    /// One expression per word of the row; `u8:EXPR` and `u16:EXPR` emit narrower values (default `u32`). The
    /// fields of the entry are `$name`, its index is `$index`.
    pub row: Vec<ExprSrc>,
}

/// P2. A framework declares a registry; patchkit builds its row table.
#[derive(Clone, Debug, Deserialize)]
pub struct RegistryDef {
    pub name: String,
    /// Index of the first entry (expression, static).
    pub first: ExprSrc,
    /// Most entries the framework can take.
    pub max: u32,
    /// A device limit (`[limits]` of the device file, see `devdata::LIMIT_NAMES`) that caps the entries on that device below `max`.
    #[serde(default)]
    pub limit: Option<String>,
    pub region: String,
    #[serde(default)]
    pub devices: Vec<String>,
    /// The window of `core/dsp-link` this registry fills: patchkit then also defines `window<N>.rows` and `window<N>.count` (the symbols of `<name>.rows` and `<name>.count`), so
    /// the link names its windows and not the registries that fill them. Two registries cannot take one window.
    #[serde(default)]
    pub window: Option<u32>,
    /// One all-zero row behind the entries (not counted in `<reg>.count`): a table a routine scans until a zero row.
    #[serde(default)]
    pub terminator: bool,
    #[serde(default)]
    pub field: Vec<FieldDef>,
    /// Permanent entry numbers: a TOML file of the framework (path relative to the module) with, per device, the
    /// highest number the framework supports (`last`) and one number per entry, keyed `"<module id>:<entry id>"`
    /// (`[dt2.alloc]`). An entry's index is its allocated number, not `first + k`. The registry then spans
    /// `first ..= highest selected number`; a number nobody selected is a gap row built from `[registry.gap]`.
    #[serde(default)]
    pub index_table: Option<String>,
    /// Field values of a gap row (the registry's field defaults fill the rest).
    #[serde(default)]
    pub gap: Option<BTreeMap<String, toml::Value>>,
    /// The registry takes no entry from a patched-in module: its rows are made at run time. The text says why and is part of the error that a module with an entry gets.
    #[serde(default)]
    pub refuse_entries: Option<String>,
    /// Modules that may still add entries to a registry with `refuse_entries` (`core/rows` reserves the rows that run-time machines fill).
    #[serde(default)]
    pub refuse_entries_except: Vec<String>,
}

/// The parsed `index_table` of a registry: device -> numbers.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct AllocTable {
    #[serde(flatten)]
    pub devices: BTreeMap<String, DevAlloc>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DevAlloc {
    /// The highest index the framework supports on this device.
    pub last: i64,
    #[serde(default)]
    pub alloc: BTreeMap<String, i64>,
    /// First number of the range reserved for run-time modules (`core/rows` reserves `dynamic_first ..= last`).
    #[serde(default)]
    pub dynamic_first: Option<i64>,
    /// How many stock machine types the firmware has (types `0 .. stock_types`; the numbers up to `dynamic_first` that are not stock are built-in or gap rows).
    #[serde(default)]
    pub stock_types: Option<i64>,
}

impl AllocTable {
    pub fn parse(text: &str) -> Result<AllocTable> {
        let t: AllocTable = toml::from_str(text)?;
        for (dev, d) in &t.devices {
            if crate::devdata::by_short(dev).is_none() {
                return Err(err!("allocation table: unknown device [{dev}]"));
            }
            let mut seen: BTreeMap<i64, &str> = BTreeMap::new();
            for (k, v) in &d.alloc {
                if *v < 0 || *v > d.last {
                    return Err(err!(
                        "allocation table [{dev}]: {k} = {v} is outside 0..={}",
                        d.last
                    ));
                }
                if let Some(prev) = seen.insert(*v, k) {
                    return Err(err!(
                        "allocation table [{dev}]: {prev} and {k} both have number {v}"
                    ));
                }
            }
            d.check_dynamic(dev)?;
        }
        Ok(t)
    }
}

impl DevAlloc {
    /// Check the run-time range: a static `alloc` number never lies in it (run-time machines take their number at load,
    /// docs/design/module-sdk.md 11.5 D7).
    fn check_dynamic(&self, dev: &str) -> Result<()> {
        let Some(first) = self.dynamic_first else {
            return Ok(());
        };
        // the range belongs to the run-time modules; `core/rows` reserves its rows there
        if let Some((k, v)) = self
            .alloc
            .iter()
            .find(|(k, v)| **v >= first && !k.starts_with("core/rows:"))
        {
            return Err(err!(
                "allocation table [{dev}]: {k} = {v} lies in the run-time range {first}.."
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct FieldDef {
    pub name: String,
    /// `u8`, `u16`, `u32`, `cstr` (a pointer to a string placed behind the rows) or `sym` (an expression; a symbol
    /// of any module, or `<registry>.<id>.index`)
    pub kind: String,
    #[serde(default)]
    pub max_len: Option<usize>,
    #[serde(default)]
    pub default: Option<toml::Value>,
}

/// P2. A content module adds an entry: `[[entry]] registry = "machines", id = "pluck", <field> = value ...`.
#[derive(Clone, Debug, Deserialize)]
pub struct EntryDef {
    pub registry: String,
    pub id: String,
    #[serde(default)]
    pub devices: Vec<String>,
    /// A reservation: the entry stands for `<id>0 ..= <id>(n-1)` on each of its `devices`, n being this expression over the device file's
    /// `[limits]` (`8 * fx_slots`). Expanded when the manifest loads (`Manifest::expand_reservations`); no entry keeps it afterwards.
    #[serde(default)]
    pub count: Option<ExprSrc>,
    #[serde(flatten)]
    pub fields: BTreeMap<String, toml::Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ModuleKind {
    Machine,
    Fx,
    Service,
    Raw,
    Framework,
}

/// What a `core/*` module is in the layering (docs/ARCHITECTURE.md): the loader and policy owner, the reset-time installer, an adapter to
/// one firmware plug-in point, or an app that uses the adapters' APIs. Checked by `tools/devtools/layercheck.py`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModuleRole {
    Runtime,
    Installer,
    Adapter,
    App,
    /// A service provider (a `.dks`; any category): needs `service` in [module].
    Service,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ModuleInfo {
    /// `category/name`; unique in a library (it need not equal the directory)
    pub id: String,
    pub version: String,
    pub name: String,
    pub category: String,
    /// The layer of a `core` module (required for `category = "core"`, see `ModuleRole`)
    #[serde(default)]
    pub role: Option<ModuleRole>,
    /// With `role = "service"`: the service the module provides.
    #[serde(default)]
    pub service: Option<String>,
    /// With `role = "service"`: the order its row joins the runtime's callback table.
    #[serde(default)]
    pub callback_order: Option<u32>,
    /// What the module is; `framework` is internal (core modules)
    #[serde(rename = "type")]
    pub kind: ModuleKind,
    pub author: String,
    pub status: String,
    pub summary: String,
    #[serde(default)]
    pub requires: Vec<String>,
    #[serde(default)]
    pub conflicts: Vec<String>,
    /// Restrict to these ports (`dt2-1.17`); empty = any firmware whose anchors resolve.
    #[serde(default)]
    pub ports: Vec<String>,
    /// Names of anchors and hooks that the module can do without. A firmware whose port lacks one still takes the module: the
    /// object's link to the anchor is 0, a hook op of that name is skipped (and the tail symbols of its site, `hook.<site>.tail`, are 0),
    /// and the plan lists `<owner>:<name>` under `disabled`. The module's code checks the link for 0 before it uses it.
    #[serde(default)]
    pub optional_anchors: Vec<String>,
    /// A module that is loaded at run time (`patchkit pack`, a `.dkm`), never patched into an image. Its typed sections
    /// are not lowered into registry rows; the packer lowers them into the `.dkm` `register` records.
    #[serde(default)]
    pub dynamic: bool,
    /// Tables of the device file that the module reads, as dotted paths (`input.keys`). Every device whose patch sets include the module must have them
    /// (`devgen::check_device_tables` for `patchkit gen`, `devgen::check_module_tables` for the generator of the module, `build` and `pack`); the module's `[[gen]]` constants come from them.
    #[serde(default)]
    pub needs_device: Vec<String>,
    /// Device switches that make this module part of a patch set: `{ switch = "card.guard.enabled", with = "core/runtime" }` says that on a device whose file has that
    /// boolean true, every module set that holds `with` must hold this module, and that a set that holds this module on a device where the boolean is not true is refused
    /// (`devgen::check_needed_when`, run by `patchkit gen` on the named patch sets and by `apply` on the resolved set).
    #[serde(default)]
    pub needed_when: Vec<NeededWhen>,
}

/// One entry of `[module] needed_when`.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NeededWhen {
    /// A boolean of a nested table of the device file, by dotted path.
    pub switch: String,
    /// The module whose presence makes this module required while the switch is on.
    pub with: String,
}

impl ModuleInfo {
    /// A module the run-time loader takes as a `.dkm`: not `core`, not a framework, and dynamic, raw or a service
    /// (the rule of the workbench library and of `apps/web/src/data/shipped.mjs`).
    pub fn is_runtime(&self) -> bool {
        self.category != "core"
            && !matches!(self.kind, ModuleKind::Framework)
            && (self.dynamic || matches!(self.kind, ModuleKind::Raw | ModuleKind::Service))
    }

    /// Whether the module builds for the device `short` (`dt2`): no `ports`, or a port of that device.
    pub fn builds_for(&self, short: &str) -> bool {
        self.ports.is_empty()
            || self
                .ports
                .iter()
                .any(|p| p.split('-').next() == Some(short))
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct SystemPackageRef {
    pub path: String,
}

/// `[[object]] requires`: a capability of `devices/*.toml` `[capabilities]` the device must have.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ObjectRequires {
    /// `sharc`, `peer` or `none`: the `dsp` capability.
    #[serde(default)]
    pub dsp: Option<String>,
}

impl ObjectRequires {
    fn matches(&self, caps: &crate::devdata::Capabilities) -> bool {
        self.dsp.as_ref().is_none_or(|d| *d == caps.dsp)
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct ObjectRef {
    pub path: String,
    /// Port region the object is placed in: `dsp.l2`, `cf.expansion`, `cf.flash_cave`, or the `peer.voice` package payload. Empty for a payload (`payload`), which is placed in nothing.
    #[serde(default)]
    pub place: String,
    /// `"<service>.<kind>"`: the file at `path` is not an object but a body that the service `<service>` installs for the module as its local kind `<kind>` (a decimal u16;
    /// the `Payloads` part). Its text is the body in hex (whitespace allowed). The packer writes it behind the image and a `PAYLOADS` item in the header table, and the owner
    /// becomes a hard need.
    #[serde(default)]
    pub payload: Option<String>,
    /// Restrict to these devices (`dt2`, `dn2`); empty = all.
    #[serde(default)]
    pub devices: Vec<String>,
    /// Restrict to the devices whose `[capabilities]` match, as `requires = { dsp = "sharc" }`. `Manifest::resolve_object_requires` turns it into
    /// `devices` when the module is loaded, so everything after the load sees the devices. An object has `requires` or `devices`, not both.
    #[serde(default)]
    pub requires: Option<ObjectRequires>,
    /// Undefined symbol -> anchor name (an undefined symbol named like an anchor needs no entry).
    #[serde(default)]
    pub externs: BTreeMap<String, String>,
    /// Undefined symbols that resolve to 0 when no selected module provides them (an optional link to another module).
    #[serde(default)]
    pub optional: Vec<String>,
    /// Symbols of bss blocks that only a device whose `[memory] runtime_buffers` is `static` uses (the runtime's `DKRT_RESERVE`). On a `heap` device the block is linked with
    /// size 0 (its symbol keeps an address and nothing reads it), so the bytes stay free. The one place that decides it is [`ObjectRef::for_device`].
    #[serde(default)]
    pub static_bss: Vec<String>,
}

impl ObjectRef {
    /// The object as the device `dev` links it: `object` itself, or with the `static_bss` blocks emptied on a device whose runtime buffers come from the heap.
    pub fn for_device<'a>(
        &self,
        object: &'a crate::dko::Dko,
        dev: &str,
    ) -> std::borrow::Cow<'a, crate::dko::Dko> {
        let heap = crate::devdata::by_short(dev).is_some_and(|d| d.runtime_heap);
        if !heap || self.static_bss.is_empty() {
            return std::borrow::Cow::Borrowed(object);
        }
        let mut out = object.clone();
        for symbol in &self.static_bss {
            let section = object
                .symbols
                .iter()
                .find(|s| &s.name == symbol)
                .and_then(|s| s.section.clone());
            for s in out
                .sections
                .iter_mut()
                .filter(|s| s.kind == "bss" && Some(&s.name) == section.as_ref())
            {
                s.size = 0;
            }
        }
        std::borrow::Cow::Owned(out)
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct Op {
    /// `write`, `hook` or `stub`
    pub op: String,
    #[serde(default)]
    pub anchor: String,
    /// write: `PREFIX.*` repeats the op for every anchor named `PREFIX.<number>` (a multi-site rule of
    /// `tools/patchkit/port_resolve.py`), in numeric order; `this` names the current anchor in expressions.
    #[serde(default)]
    pub anchors: Option<String>,
    /// write: the new value (expression) and its width in bytes (1, 2 or 4), range checked
    #[serde(default)]
    pub value: Option<ExprSrc>,
    #[serde(default)]
    pub width: Option<u32>,
    /// hook: the declared hook this op attaches to; its site, offset and mode come from the port file
    #[serde(default)]
    pub hook: Option<String>,
    /// hook: `run` (default; the displaced instructions run in `hook.<anchor>.tail`) or `drop`
    #[serde(default)]
    pub displaced: Option<String>,
    /// hook: `cf` or `sharc`; optional, must agree with the anchor
    #[serde(default)]
    pub cpu: Option<String>,
    /// hook: region of the tail (default `cf.expansion` / `dsp.l2`)
    #[serde(default)]
    pub place: Option<String>,
    #[serde(default)]
    pub devices: Vec<String>,
    /// byte offset from the anchor address
    #[serde(default)]
    pub offset: i64,
    /// retarget: the module symbol the call or jump now goes to
    pub to: Option<String>,
    /// write: the new bytes
    pub hex: Option<String>,
    /// write: sha256 of the bytes being replaced (never the bytes themselves)
    pub expect_sha256: Option<String>,
    #[serde(default)]
    pub reloc: Vec<OpReloc>,
    /// stub: the declared slot the stub loads (a `[[slot]]` of the module)
    #[serde(default)]
    pub slot: Option<String>,
    /// stub: the register the stub overwrites (`d0`..`d7`, `a0`..`a6`); it must be one the hook's contract lets the hook clobber
    #[serde(default)]
    pub scratch: Option<String>,
    /// stub: expression of a hand-written stock path; the stub jumps there instead of running the re-encoded displaced instructions
    #[serde(default)]
    pub tail: Option<String>,
    /// stub: `taken` or `fallthrough`: the site ends in a conditional branch, and the stub looks at its slot only when that branch would be taken (`taken`) or would not be
    /// (`fallthrough`). The displaced instructions before the branch run first, then the stock branch decides, so the other outcome runs the stock path without a slot test.
    #[serde(default)]
    pub when: Option<String>,
}

/// `[[info]] name = "rows_info", symbol = "rows_info", devices = ["dt2"]`: an entry of the image's info table: the hash of `name` and the address that the
/// expression `symbol` evaluates to (a global symbol of the module's objects). `name` is what a service passes to `dkc_info` (as its name hash); it shares one
/// namespace with the `[[slot]]` names of all image adapters, and `patchkit apply` refuses two entries with one hash.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InfoDef {
    pub name: String,
    /// Expression of the address; default: the symbol named `name`.
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub devices: Vec<String>,
}

/// `[[slot]] name = "frame_type", devices = ["dn2"]`: one 4-byte pointer slot in the module's data region, zero at build.
#[derive(Clone, Debug, Deserialize)]
pub struct SlotDef {
    pub name: String,
    #[serde(default)]
    pub devices: Vec<String>,
    /// region of the slot words (default `cf.expansion`); a CF slot only
    #[serde(default)]
    pub place: Option<String>,
    /// `"cf"` (default): a pointer word in the module's data that a ColdFire `op = "stub"` loads. `"dsp"`: the slot of a SHARC hook stub: `name` is an entry of `[dsp.slots]` of
    /// `sdk/sdk.toml` (a word of core/dsp-link's slot block, which the module's DSP stub reads); the module reserves no word, the info table gets the entry with the slot's index.
    #[serde(default)]
    pub space: Option<String>,
}

impl SlotDef {
    /// The slot is a word of core/dsp-link's slot block (`space = "dsp"`).
    pub fn is_dsp(&self) -> bool {
        self.space.as_deref() == Some("dsp")
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct OpReloc {
    pub offset: u64,
    #[serde(rename = "type")]
    pub rtype: String,
    pub symbol: String,
    #[serde(default)]
    pub addend: i64,
}

/// `[[repack]] role = "cf2", dest = 0x.., stage_end = 0x.., len = N, sha256 = "..."`: the module unpacks the section of `role` in place. The packed stream is read so that it ends at
/// `stage_end` and is unpacked from `dest` upward; patchkit refuses the build when the unpacked output would reach stream bytes that are not read yet
/// (`aplib::inplace_margin` is not above 0). The module's code uses the same two addresses.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RepackDef {
    pub role: String,
    pub dest: u64,
    pub stage_end: u64,
    /// The length and SHA-256 (hex) of the section's decoded stock bytes, which the module checks after it unpacks them; patchkit refuses a stock
    /// section that differs, because the module would refuse it at every boot.
    pub len: u64,
    pub sha256: String,
    #[serde(default)]
    pub devices: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Claim {
    pub resource: String,
    #[serde(default)]
    pub devices: Vec<String>,
}

/// A body a module carries for a service (`[[object]] payload = "<service>.<kind>"`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayloadBody {
    pub service: String,
    pub kind: u16,
    pub body: Vec<u8>,
}

/// The service and the local kind of a payload name `<service>.<kind>`: the service is a name of `local_service_name`, the kind a decimal u16.
pub fn parse_payload_name(name: &str) -> Result<(String, u16)> {
    let (service, kind) = name
        .rsplit_once('.')
        .ok_or_else(|| err!("payload {name:?}: write \"<service>.<kind>\""))?;
    let kind: u16 = kind.parse().map_err(|_| {
        err!("payload {name:?}: the kind {kind:?} is not a decimal number below 65536")
    })?;
    if !local_service_name(service) {
        return Err(err!("payload {name:?}: {service:?} is not a service name"));
    }
    Ok((service.to_string(), kind))
}

/// The bytes of a payload file: hex digits, whitespace allowed.
fn payload_bytes(path: &str, text: &str) -> Result<Vec<u8>> {
    let digits: Vec<u8> = text.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if digits.len() % 2 != 0 || !digits.iter().all(u8::is_ascii_hexdigit) {
        return Err(err!(
            "{path}: a payload file is an even number of hex digits"
        ));
    }
    Ok(digits
        .chunks(2)
        .map(|p| u8::from_str_radix(std::str::from_utf8(p).unwrap_or("0"), 16).unwrap_or(0))
        .collect())
}

#[derive(Clone, Debug)]
pub struct Module {
    pub manifest: Manifest,
    pub objects: Vec<Dko>,
    /// The bodies of the `[[object]]` entries with `payload` (those entries are not in `manifest.object`), in manifest order.
    pub payloads: Vec<PayloadBody>,
    /// parsed `index_table` files, by registry name
    pub alloc: BTreeMap<String, AllocTable>,
    /// sha256 of the manifest text and the object texts, in order (for the plan)
    pub digest: String,
    /// The directory of the manifest (empty for a module built from parts)
    pub dir: std::path::PathBuf,
}

impl Module {
    /// Build a module from its manifest text and a reader for the object paths it names.
    pub fn from_parts(
        manifest_text: &str,
        read: &dyn Fn(&str) -> Result<String>,
    ) -> Result<Module> {
        Self::from_parts_with(manifest_text, read, false)
    }

    /// Like `from_parts`, but an object that cannot be read is left out of `objects` (only `patchkit gen` loads this way: the generated
    /// headers are inputs of the build that makes the objects). Such a module must not be applied or packed.
    pub fn from_parts_lenient(
        manifest_text: &str,
        read: &dyn Fn(&str) -> Result<String>,
    ) -> Result<Module> {
        Self::from_parts_with(manifest_text, read, true)
    }

    fn from_parts_with(
        manifest_text: &str,
        read: &dyn Fn(&str) -> Result<String>,
        lenient: bool,
    ) -> Result<Module> {
        let mut manifest: Manifest = toml::from_str(manifest_text)?;
        manifest.validate_header()?;
        manifest.resolve_object_requires()?;
        manifest.expand_reservations()?;
        let mut objects = vec![];
        let mut payloads = vec![];
        let mut all = manifest_text.to_string();
        // a payload is no object: it has no `place` and is read as a body, and `manifest.object` keeps only the objects (the code that pairs them with `objects` relies on it)
        let (bodies, objs): (Vec<ObjectRef>, Vec<ObjectRef>) = std::mem::take(&mut manifest.object)
            .into_iter()
            .partition(|o| o.payload.is_some());
        manifest.object = objs;
        for o in &manifest.object {
            if o.place.is_empty() {
                return Err(err!(
                    "{}: [[object]] {:?} needs `place` (or `payload`)",
                    manifest.module.id,
                    o.path
                ));
            }
        }
        for o in &bodies {
            let (service, kind) = parse_payload_name(o.payload.as_deref().unwrap_or_default())?;
            if !o.place.is_empty() {
                return Err(err!(
                    "{}: the payload {:?} has no `place`",
                    manifest.module.id,
                    o.path
                ));
            }
            if payloads
                .iter()
                .any(|p: &PayloadBody| p.service == service && p.kind == kind)
            {
                return Err(err!(
                    "{}: two payloads for {service}.{kind}",
                    manifest.module.id
                ));
            }
            let t = match read(&o.path) {
                Ok(t) => t,
                Err(_) if lenient => continue,
                Err(e) => return Err(e),
            };
            all.push_str(&t);
            payloads.push(PayloadBody {
                service,
                kind,
                body: payload_bytes(&o.path, &t)?,
            });
        }
        for o in &manifest.object {
            let t = match read(&o.path) {
                Ok(t) => t,
                Err(_) if lenient => continue,
                Err(e) => return Err(e),
            };
            all.push_str(&t);
            objects.push(Dko::parse(&t).map_err(|e| err!("{}: {e}", o.path))?);
        }
        let mut alloc = BTreeMap::new();
        for r in &manifest.registry {
            if let Some(path) = &r.index_table {
                let t = read(path)?;
                all.push_str(&t);
                let a = AllocTable::parse(&t).map_err(|e| err!("{path}: {e}"))?;
                alloc.insert(r.name.clone(), a);
            }
        }
        crate::prim::validate_manifest(&manifest)?;
        Ok(Module {
            manifest,
            objects,
            payloads,
            alloc,
            digest: sha256_hex(all.as_bytes()),
            dir: Default::default(),
        })
    }

    pub fn id(&self) -> &str {
        &self.manifest.module.id
    }

    pub fn tag(&self) -> String {
        format!(
            "{}@{}",
            self.manifest.module.id, self.manifest.module.version
        )
    }
}

#[derive(Clone, Debug, Default)]
pub struct Library {
    pub modules: Vec<Module>,
}

impl Library {
    pub fn get(&self, id: &str) -> Option<&Module> {
        self.modules.iter().find(|m| m.id() == id)
    }

    /// The system package object that accompanies this selection's resident runtime.
    pub fn system_package_object(&self, ids: &[String]) -> Option<std::path::PathBuf> {
        let id = ids.iter().find(|id| *id == "core/runtime")?;
        let runtime = self.get(id)?;
        let package = runtime.manifest.system_package.as_ref()?;
        Some(runtime.dir.join(&package.path))
    }

    /// Lower the typed sections of every module with the device models (`crate::typed`).
    pub fn lower(&mut self, models: &crate::typed::Models) -> Result<()> {
        for m in &mut self.modules {
            crate::typed::lower(&mut m.manifest, models)
                .map_err(|e| err!("{}: {e}", m.manifest.module.id))?;
        }
        Ok(())
    }

    /// The selection plus everything it requires, transitively. Returns the full list (the selection first, in the
    /// order given, then the added modules in the order found) and the added ones. Refuses a module that is not in
    /// the library, a requirement that is missing, and a `requires` cycle.
    pub fn with_requires(&self, ids: &[String]) -> Result<(Vec<String>, Vec<String>)> {
        fn visit(
            lib: &Library,
            id: &str,
            stack: &mut Vec<String>,
            done: &mut Vec<String>,
        ) -> Result<()> {
            if stack.iter().any(|s| s == id) {
                return Err(err!("requires cycle: {} -> {id}", stack.join(" -> ")));
            }
            if done.iter().any(|d| d == id) {
                return Ok(());
            }
            let m = lib.get(id).ok_or_else(|| match stack.last() {
                Some(by) => err!("{by} requires {id}, which is not in the module library"),
                None => err!("unknown module {id}"),
            })?;
            stack.push(id.to_string());
            for r in &m.manifest.module.requires {
                visit(lib, r, stack, done)?;
            }
            stack.pop();
            done.push(id.to_string());
            Ok(())
        }
        let mut done: Vec<String> = vec![];
        for id in ids {
            visit(self, id, &mut vec![], &mut done)?;
        }
        let mut all: Vec<String> = vec![];
        for id in ids {
            if !all.contains(id) {
                all.push(id.clone());
            }
        }
        let added: Vec<String> = done.into_iter().filter(|d| !all.contains(d)).collect();
        all.extend(added.iter().cloned());
        Ok((all, added))
    }
}

/// How a scan of the module roots gets the objects of content modules (`category` other than `core`): they are build output in the cache
/// `out/cache/dko` (`crate::build`), not files of the module. A stale or missing object is built on demand with the toolchain.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy)]
pub struct Build<'a> {
    /// The repository root: the toolchain and the cache are there.
    pub root: &'a std::path::Path,
    /// Load the objects of the content modules with these ids only (built when stale); the other content modules load without objects
    /// (as in `from_parts_lenient`), so nothing is hashed or built for them and no toolchain is needed. Lenient generation reads their
    /// existing cache without checking freshness or building. `None`: all content modules.
    pub only: Option<&'a [String]>,
    /// Build defines (`DK_TRACE`) for the objects built on demand; they are part of the cache key (`crate::build::toolchain::Env::defines`).
    pub defines: &'a [String],
}

/// The roots of the image modules and service files, whose objects are committed.
pub const CORE_MODULE_ROOTS: &[&str] = &["runtime", "services"];

/// The module library's committed roots, in the same order as tools/patchkit/modroots.py.
pub const REPO_MODULE_ROOTS: &[&str] =
    &["modules", "runtime", "services", "tests/fixtures/modules"];

/// Where a module library comes from, besides the repository's module roots and PATCHKIT_MODULES.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Default, Clone)]
pub struct LibrarySource {
    /// `--manifest PATH` values: extra module manifests.
    pub manifests: Vec<std::path::PathBuf>,
    /// `--modules-dir DIR`: extra module roots.
    pub modules_dirs: Vec<std::path::PathBuf>,
    /// `--trace`: builds with DK_TRACE defined.
    pub trace: bool,
}

/// The committed module roots of the repository, then the extra roots of `src.modules_dirs` and the PATCHKIT_MODULES
/// environment variable (a path list), in that order. Generated modules (derived from a firmware) live there. Content modules get their
/// objects from the cache `out/cache/dko`; a stale object is built.
/// With `lenient`, a module whose object files are missing still loads (for `gen`); with `only`, the objects of these
/// content modules only are loaded or built (`pack` and `apply`: the others load without objects).
#[cfg(not(target_arch = "wasm32"))]
pub fn library_with(
    root: &std::path::Path,
    src: &LibrarySource,
    lenient: bool,
    only: Option<&[String]>,
) -> Result<Library> {
    // `--trace` builds the modules with DK_TRACE defined (C: -DDK_TRACE; SHARC+: `#ifdef DK_TRACE`)
    let defines: Vec<String> = if src.trace {
        vec!["DK_TRACE".into()]
    } else {
        vec![]
    };
    let mut lib = Library::scan_repo_defined(root, lenient, only, &defines)?;
    let mut extra: Vec<std::path::PathBuf> = src.modules_dirs.clone();
    if let Some(v) = std::env::var_os("PATCHKIT_MODULES") {
        extra.extend(std::env::split_paths(&v));
    }
    let build = Build {
        root,
        only,
        defines: &defines,
    };
    // an extra root inside a repository root is scanned with that root: scanning it again would find each of its modules twice
    let repo_roots: Vec<_> = REPO_MODULE_ROOTS
        .iter()
        .filter_map(|r| root.join(r).canonicalize().ok())
        .collect();
    for d in extra {
        let inside_repo = d
            .canonicalize()
            .is_ok_and(|c| repo_roots.iter().any(|r| c.starts_with(r)));
        if d.is_dir() && !inside_repo {
            lib.extend_unique(Library::scan_in(Some(build), &d, lenient)?.modules)?;
        }
    }
    lib.lower(&crate::typed::Models::from_dir(&root.join("devices"))?)?;
    Ok(lib)
}

/// Explicit manifests replace all discovery roots, including PATCHKIT_MODULES. They must include
/// the selected IDs, their requires closure and any allocation providers used by generation.
#[cfg(not(target_arch = "wasm32"))]
pub fn selected_library(
    root: &std::path::Path,
    src: &LibrarySource,
    lenient: bool,
    only: &[String],
    selected: &[String],
) -> Result<Library> {
    if src.manifests.is_empty() {
        return library_with(root, src, lenient, Some(only));
    }
    let defines = if src.trace {
        vec!["DK_TRACE".to_string()]
    } else {
        vec![]
    };
    let mut lib = Library::from_manifests(
        Build {
            root,
            only: Some(only),
            defines: &defines,
        },
        &src.manifests,
        lenient,
        selected,
    )?;
    lib.lower(&crate::typed::Models::from_dir(&root.join("devices"))?)?;
    if lenient && lib.get("core/rows").is_none() {
        for id in selected {
            let m = lib.get(id).unwrap();
            if !m.manifest.gens.is_empty() || !m.manifest.machine.is_empty() {
                return Err(Error(format!(
                    "{id}: generation requires --manifest for core/rows (machine allocations)"
                )));
            }
        }
    }
    Ok(lib)
}

#[cfg(not(target_arch = "wasm32"))]
impl Library {
    /// Every `module.toml` under `root` (a module root), without lowering.
    fn read_root(
        root: &std::path::Path,
        lenient: bool,
        build: Option<(&crate::build::toolchain::Env, Build)>,
    ) -> Result<Vec<Module>> {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            let Ok(rd) = std::fs::read_dir(dir) else {
                return;
            };
            let mut es: Vec<_> = rd.filter_map(|e| e.ok()).map(|e| e.path()).collect();
            es.sort();
            for p in es {
                if p.is_dir() {
                    walk(&p, out);
                } else if p.file_name().is_some_and(|n| n == "module.toml") {
                    out.push(p);
                }
            }
        }
        let mut found = vec![];
        walk(root, &mut found);
        Self::read_paths(&found, lenient, build)
    }

    /// Read only the named manifests, without walking module roots or lowering.
    fn read_paths(
        paths: &[std::path::PathBuf],
        lenient: bool,
        build: Option<(&crate::build::toolchain::Env, Build)>,
    ) -> Result<Vec<Module>> {
        let mut modules = vec![];
        for p in paths {
            let dir = p.parent().unwrap().to_path_buf();
            let text = std::fs::read_to_string(&p).map_err(|e| err!("{}: {e}", p.display()))?;
            // a content module's objects come from the cache (built when stale); the others are files of the module
            let built = match build {
                Some((env, b)) => {
                    let m = crate::build::ModuleToml::parse(&text)
                        .map_err(|e| err!("{}: {e}", p.display()))?;
                    let allow = b.only.is_none_or(|ids| ids.iter().any(|i| i == m.id()));
                    Some((env, m, allow))
                }
                None => None,
            };
            let read = |rel: &str| -> Result<String> {
                if let Some((env, m, allow)) = &built
                    && m.builds(rel)
                {
                    if !allow {
                        if lenient {
                            return crate::build::read_cached_object(env, &dir, m, rel);
                        }
                        return Err(err!("{rel}: not loaded"));
                    }
                    return crate::build::load_object(env, &dir, m, rel);
                }
                std::fs::read_to_string(dir.join(rel))
                    .map_err(|e| err!("{}: {e}", dir.join(rel).display()))
            };
            let skip_missing = lenient || built.as_ref().is_some_and(|(_, _, allow)| !allow);
            let mut m = Module::from_parts_with(&text, &read, skip_missing)
                .map_err(|e| err!("{}: {e}", p.display()))?;
            m.dir = dir;
            modules.push(m);
        }
        Ok(modules)
    }

    /// Manifest metadata only: never read objects, source files or allocation tables.
    fn read_headers(paths: &[std::path::PathBuf]) -> Result<Library> {
        let mut headers = Library::default();
        for path in paths {
            let text =
                std::fs::read_to_string(path).map_err(|e| err!("{}: {e}", path.display()))?;
            crate::build::ModuleToml::parse(&text).map_err(|e| err!("{}: {e}", path.display()))?;
            let manifest = toml::from_str(&text).map_err(|e| err!("{}: {e}", path.display()))?;
            headers.extend_unique(vec![Module {
                manifest,
                objects: vec![],
                payloads: vec![],
                alloc: BTreeMap::new(),
                digest: String::new(),
                dir: path.parent().unwrap().to_path_buf(),
            }])?;
        }
        Ok(headers)
    }

    /// Validate every repository and test-fixture manifest and its requires graph without reading
    /// objects or lowering. Model, descriptor, allocation and firmware checks stay with pack/gen/apply.
    pub fn catalog_check(root: &std::path::Path) -> Result<usize> {
        fn walk(dir: &std::path::Path, paths: &mut Vec<std::path::PathBuf>) -> Result<()> {
            let rd = match std::fs::read_dir(dir) {
                Ok(rd) => rd,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(err!("{}: {e}", dir.display())),
            };
            let mut entries = rd
                .map(|e| e.map(|e| e.path()))
                .collect::<std::io::Result<Vec<_>>>()
                .map_err(|e| err!("{}: {e}", dir.display()))?;
            entries.sort();
            for path in entries {
                if path.is_dir() {
                    walk(&path, paths)?;
                } else if path.file_name().is_some_and(|n| n == "module.toml") {
                    paths.push(path);
                }
            }
            Ok(())
        }
        let mut paths = vec![];
        for dir in REPO_MODULE_ROOTS {
            walk(&root.join(dir), &mut paths)?;
        }
        let headers = Self::read_headers(&paths)?;
        for m in &headers.modules {
            m.manifest
                .validate_header()
                .and_then(|()| crate::prim::validate_manifest(&m.manifest))
                .map_err(|e| err!("{}: {e}", m.dir.join("module.toml").display()))?;
        }
        let ids: Vec<_> = headers.modules.iter().map(|m| m.id().to_string()).collect();
        headers.with_requires(&ids)?;
        Ok(headers.modules.len())
    }

    /// An explicit manifest library, without discovery or lowering. The caller supplies all required modules; the selection
    /// and dependency closure are validated before loading objects. Paths are used as given (relative to the working directory).
    pub fn from_manifests(
        build: Build,
        paths: &[std::path::PathBuf],
        lenient: bool,
        selected: &[String],
    ) -> Result<Library> {
        // Validate the complete explicit selection before any objects are read or built.
        let headers = Self::read_headers(paths)?;
        headers.with_requires(selected)?;
        // Support manifests (for example core/rows allocations) are explicit inputs too;
        // validate their requirements rather than silently accepting a partial library.
        let ids: Vec<_> = headers.modules.iter().map(|m| m.id().to_string()).collect();
        headers.with_requires(&ids)?;
        let closure = build
            .only
            .map(|ids| headers.with_requires(ids).map(|(all, _)| all))
            .transpose()?;
        let build = Build {
            only: closure.as_deref(),
            ..build
        };
        let env = crate::build::toolchain::Env::new(build.root).with_defines(build.defines);
        let mut lib = Library::default();
        lib.extend_unique(Self::read_paths(paths, lenient, Some((&env, build)))?)?;
        Ok(lib)
    }

    /// Add modules; refuses an id that is already there (the error names both directories).
    pub fn extend_unique(&mut self, more: Vec<Module>) -> Result<()> {
        for m in more {
            if let Some(o) = self.get(m.id()) {
                return Err(err!(
                    "duplicate module id {}: {} and {}",
                    m.id(),
                    o.dir.display(),
                    m.dir.display()
                ));
            }
            self.modules.push(m);
        }
        Ok(())
    }

    /// The committed module roots of a repository, lowered with `devices/`. Content modules whose
    /// object is stale in the cache are built (it needs the toolchain: `uv run python -m tools.patchkit.pk_toolchains m68k`).
    pub fn scan_repo(root: &std::path::Path) -> Result<Library> {
        Self::scan_repo_with(root, false)
    }

    /// `scan_repo` for tests: building the content modules needs the m68k-elf toolchain (`uv run python -m tools.patchkit.pk_toolchains
    /// m68k`). Without it the test cannot run: this prints why and returns `None`. Any other error panics.
    pub fn scan_repo_or_skip(root: &std::path::Path) -> Option<Library> {
        Self::scan_repo_for_or_skip(root, None)
    }

    /// [`Library::scan_repo_or_skip`] that loads (and builds) the objects of the content modules `only` names (see [`Build::only`]).
    pub fn scan_repo_for_or_skip(
        root: &std::path::Path,
        only: Option<&[String]>,
    ) -> Option<Library> {
        if !crate::build::toolchain::Env::new(root).m68k_or_skip() {
            return None;
        }
        Some(Self::scan_repo_for(root, false, only).unwrap_or_else(|e| panic!("{e}")))
    }

    /// `scan_repo`; with `lenient`, a missing object file is left out (see `Module::from_parts_lenient`).
    pub fn scan_repo_with(root: &std::path::Path, lenient: bool) -> Result<Library> {
        Self::scan_repo_for(root, lenient, None)
    }

    /// `scan_repo_with`; with `only`, the objects of these content modules only are loaded (see [`Build::only`]).
    pub fn scan_repo_for(
        root: &std::path::Path,
        lenient: bool,
        only: Option<&[String]>,
    ) -> Result<Library> {
        Self::scan_repo_defined(root, lenient, only, &[])
    }

    /// [`Library::scan_repo_for`] with build `defines` for the objects it builds (a traced build: `DK_TRACE`).
    pub fn scan_repo_defined(
        root: &std::path::Path,
        lenient: bool,
        only: Option<&[String]>,
        defines: &[String],
    ) -> Result<Library> {
        let env = crate::build::toolchain::Env::new(root).with_defines(defines);
        let b = Build {
            root,
            only,
            defines,
        };
        let mut lib = Library::default();
        for dir in REPO_MODULE_ROOTS {
            lib.extend_unique(Self::read_root(&root.join(dir), lenient, Some((&env, b)))?)?;
        }
        lib.lower(&crate::typed::Models::from_dir(&root.join("devices"))?)?;
        Ok(lib)
    }

    /// Every `module.toml` under `root` (a module root); lowered when `devices/` sits next to it. Objects are only read from files.
    pub fn scan(root: &std::path::Path) -> Result<Library> {
        Self::scan_with(root, false)
    }

    /// `scan`; with `lenient`, a missing object file is left out (see `Module::from_parts_lenient`).
    pub fn scan_with(root: &std::path::Path, lenient: bool) -> Result<Library> {
        Self::scan_in(None, root, lenient)
    }

    /// `scan_with`; with `build`, the content modules of the root get their objects from the cache like in `scan_repo_for`.
    pub fn scan_in(build: Option<Build>, root: &std::path::Path, lenient: bool) -> Result<Library> {
        let env = build.map(|b| crate::build::toolchain::Env::new(b.root).with_defines(b.defines));
        let mut lib = Library::default();
        lib.extend_unique(Self::read_root(root, lenient, env.as_ref().zip(build))?)?;
        // the device models sit next to `modules/` (`devices/*.toml`); an extra module root without them
        // is lowered by the caller
        let devices = root.parent().map(|p| p.join("devices"));
        if let Some(d) = devices.filter(|d| d.is_dir()) {
            lib.lower(&crate::typed::Models::from_dir(&d)?)?;
        }
        Ok(lib)
    }
}
#[cfg(test)]
mod manifest_tests {
    use super::*;

    const HEAD: &str = "[module]\nid = \"test/m\"\nversion = \"0.1.0\"\nname = \"M\"\ncategory = \"test\"\ntype = \"machine\"\nauthor = \"digikit\"\nstatus = \"experimental\"\nsummary = \"s\"\n";

    fn load(extra: &str) -> Result<Manifest> {
        let m: Manifest = toml::from_str(&format!("{HEAD}{extra}"))?;
        m.validate_header()?;
        Ok(m)
    }

    fn resolved(objects: &str) -> Result<Vec<(String, Vec<String>)>> {
        let mut m = load(objects)?;
        m.resolve_object_requires()?;
        Ok(m.object.into_iter().map(|o| (o.path, o.devices)).collect())
    }

    /// The short names of the devices whose `[capabilities] dsp` is `dsp`, sorted.
    fn with_dsp(dsp: &str) -> Vec<String> {
        let mut v: Vec<String> = crate::devdata::all()
            .iter()
            .filter(|d| d.identity.capabilities.dsp == dsp)
            .map(|d| d.short.clone())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn a_fill_with_a_capability_filter_is_for_those_devices_only_and_its_slot_mask_drops_the_others()
     {
        let fill = "[[fill]]\nslot = \"s\"\nentry = \"f\"\nwhen = { dsp = \"sharc\" }\n";
        let m: Manifest = toml::from_str(&format!("{HEAD}{fill}")).unwrap();
        let f = &m.fills[0];
        let mut devices = entry_devices("fill", &f.devices, &f.when).unwrap();
        devices.sort();
        assert_eq!(devices, with_dsp("sharc"));
        // the packed mask holds the runtime id bit of each matching device and no bit of a device with another DSP
        let mask = crate::dkm::slot_device_flags(&devices).unwrap();
        for d in crate::devdata::all()
            .iter()
            .filter(|d| d.digikit_id.is_some())
        {
            let bit = crate::dkm::slot_device_flags(std::slice::from_ref(&d.short)).unwrap();
            assert_eq!(
                mask & bit != 0,
                d.identity.capabilities.dsp == "sharc",
                "{}",
                d.short
            );
        }
        assert!(!with_dsp("peer").is_empty());
    }

    #[test]
    fn an_object_requires_a_capability_instead_of_naming_devices() {
        let object = |path: &str, line: &str| {
            format!("[[object]]\npath = \"{path}\"\nplace = \"dsp.l2\"\n{line}\n")
        };
        let sharc = with_dsp("sharc");
        let named = &sharc[0];
        let got = resolved(&format!(
            "{}{}{}{}",
            object("all", ""),
            object("sharc", "requires = { dsp = \"sharc\" }"),
            object("peer", "requires = { dsp = \"peer\" }"),
            object("named", &format!("devices = [\"{named}\"]")),
        ))
        .unwrap();
        let devices = |path: &str| {
            let mut v = got.iter().find(|(p, _)| p == path).unwrap().1.clone();
            v.sort();
            v
        };
        assert_eq!(devices("sharc"), sharc);
        assert_eq!(devices("peer"), with_dsp("peer"));
        assert!(!sharc.is_empty() && !with_dsp("peer").is_empty());
        assert!(devices("all").is_empty(), "no requirement: every device");
        assert_eq!(devices("named"), [named.clone()]);
    }

    #[test]
    fn requires_and_devices_together_an_unknown_word_and_an_unmet_requirement_are_refused() {
        let named = &with_dsp("sharc")[0];
        let both = format!(
            "[[object]]\npath = \"a\"\nplace = \"dsp.l2\"\ndevices = [\"{named}\"]\nrequires = {{ dsp = \"sharc\" }}\n"
        );
        assert!(
            resolved(&both)
                .unwrap_err()
                .0
                .contains("both `devices` and `requires`")
        );
        let word = "[[object]]\npath = \"a\"\nplace = \"dsp.l2\"\nrequires = { dsp = \"fpga\" }\n";
        assert!(
            resolved(word)
                .unwrap_err()
                .0
                .contains("is not one of sharc, peer, none")
        );
        // `none` is a valid word; when no patchable device has it the object would be for no device, and an empty list means every device
        let none = "[[object]]\npath = \"a\"\nplace = \"dsp.l2\"\nrequires = { dsp = \"none\" }\n";
        if with_dsp("none").is_empty() {
            assert!(resolved(none).unwrap_err().0.contains("no device matches"));
        }
        let key = "[[object]]\npath = \"a\"\nplace = \"dsp.l2\"\nrequires = { cpu = \"x\" }\n";
        assert!(load(key).is_err(), "an unknown requirement key is refused");
    }

    const SERVICE_HEAD: &str = "role = \"service\"\nservice = \"ledger\"\n";

    fn load_service(extra: &str) -> Result<Manifest> {
        let head = HEAD.replace("test/m", "test/ledger").replace(
            "type = \"machine\"",
            &format!("type = \"raw\"\n{SERVICE_HEAD}"),
        );
        let m: Manifest =
            toml::from_str(&format!("{head}[[export]]\nname = \"ledger_op\"\n{extra}"))?;
        m.validate_header()?;
        Ok(m)
    }

    /// A module from its manifest text and the files it reads (`(path, text)`).
    fn module_of(extra: &str, files: &[(&str, &str)]) -> Result<Module> {
        let read = |p: &str| -> Result<String> {
            files
                .iter()
                .find(|(n, _)| *n == p)
                .map(|(_, t)| t.to_string())
                .ok_or_else(|| err!("{p}: no such file"))
        };
        Module::from_parts_lenient(&format!("{HEAD}{extra}"), &read)
    }

    #[test]
    fn a_payload_is_a_body_of_hex_for_a_service_and_a_kind_and_no_object() {
        let m = module_of(
            "[[object]]\npath = \"build/a.bin\"\npayload = \"local-ping.7\"\n",
            &[("build/a.bin", "01 02\n0aff")],
        )
        .unwrap();
        assert!(m.manifest.object.is_empty() && m.objects.is_empty());
        assert_eq!(
            m.payloads,
            [PayloadBody {
                service: "local-ping".into(),
                kind: 7,
                body: vec![1, 2, 0x0a, 0xff]
            }]
        );
    }

    #[test]
    fn a_payload_name_a_body_and_an_object_without_place_are_checked() {
        let one = |payload: &str, body: &str| {
            module_of(
                &format!("[[object]]\npath = \"b\"\npayload = \"{payload}\"\n"),
                &[("b", body)],
            )
            .map(|_| ())
            .unwrap_err()
            .to_string()
        };
        assert!(one("local-ping", "00").contains("<service>.<kind>"));
        assert!(one("local-ping.x", "00").contains("decimal"));
        assert!(one("local-ping.70000", "00").contains("decimal"));
        assert!(one("Bad Name.1", "00").contains("not a service name"));
        assert!(one("local-ping.1", "0").contains("hex digits"));
        assert!(one("local-ping.1", "zz").contains("hex digits"));
        // an object has a place
        let e = module_of("[[object]]\npath = \"b\"\n", &[("b", "{}")])
            .unwrap_err()
            .to_string();
        assert!(e.contains("needs `place`"), "{e}");
        // a payload has none, and one name is one body
        let e = module_of(
            "[[object]]\npath = \"b\"\nplace = \"cf.expansion\"\npayload = \"a.1\"\n",
            &[("b", "00")],
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("no `place`"), "{e}");
        let e = module_of(
            "[[object]]\npath = \"b\"\npayload = \"a.1\"\n[[object]]\npath = \"c\"\npayload = \"a.1\"\n",
            &[("b", "00"), ("c", "00")],
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("two payloads"), "{e}");
    }

    #[test]
    fn a_service_declares_resources_and_records_that_are_checked() {
        let m = load_service(
            "[[service.resource]]\nname = \"slots\"\nlimit = \"profile:fx_slots\"\n[[service.record]]\nname = \"row\"\nkind = 1\nlen = 8\n",
        )
        .unwrap();
        assert_eq!((m.service.resource.len(), m.service.record.len()), (1, 1));
        let e = load_service(
            "[[service.resource]]\nname = \"slots\"\nlimit = \"profile:no_such_key\"\n",
        )
        .unwrap_err()
        .to_string();
        assert!(
            e.contains("test/ledger") && e.contains("no_such_key"),
            "{e}"
        );
    }

    #[test]
    fn only_a_service_declares_resources_and_records() {
        let e = load("[[service.record]]\nname = \"row\"\nkind = 1\nlen = 8\n")
            .unwrap_err()
            .to_string();
        assert!(e.contains("role = \"service\""), "{e}");
    }

    #[test]
    fn machine_fx_and_uses_are_read() {
        let m = load("[[machine]]\nid = \"analog\"\n[[machine]]\nid = \"b-2_x\"\n[[fx]]\nid = \"fshift\"\n[uses.dt2]\nmachine_rows = 2\npage_rows = 3\nrecord_bytes = 700\ndsp_cost_voice = 6239\ndsp_cost_fx = 4200\n[uses.dn2]\nmachine_rows = 2\npage_rows = 4\n").unwrap();
        let ids = |v: &[IdRef]| v.iter().map(|r| r.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids(&m.machines), ["analog", "b-2_x"]);
        assert_eq!(ids(&m.fxs), ["fshift"]);
        assert_eq!(
            m.uses.for_device("dt2"),
            Uses {
                machine_rows: 2,
                param_rows: 0,
                page_rows: 3,
                record_bytes: 700,
                dsp_cost_voice: 6239,
                dsp_cost_fx: 4200
            }
        );
        assert_eq!(m.uses.for_device("dn2").page_rows, 4);
        let m = load("[uses.dn2]\nparam_rows = 1\n").unwrap();
        assert_eq!(m.uses.for_device("dt2"), Uses::default());
    }

    #[test]
    fn a_dsp_prefix_is_optional_and_checked() {
        let m = load("[[machine]]\nid = \"sine\"\ndsp = \"sn\"\n[[fx]]\nid = \"a-b\"\n").unwrap();
        assert_eq!(m.machines[0].dsp_prefix().0, "sn");
        assert_eq!(m.fxs[0].dsp_prefix().0, "a_b");
        for bad in ["Sn", "s-n", "", "s n"] {
            let e = load(&format!("[[machine]]\nid = \"a\"\ndsp = \"{bad}\"\n")).unwrap_err();
            assert!(e.to_string().contains("dsp"), "{bad}: {e}");
        }
    }

    #[test]
    fn no_tables_parse_as_before() {
        let m = load("").unwrap();
        assert!(m.machines.is_empty() && m.fxs.is_empty());
        assert_eq!(m.uses, UsesByDevice::default());
    }

    #[test]
    fn duplicate_and_bad_ids_are_refused() {
        let e = load("[[fx]]\nid = \"a\"\n[[fx]]\nid = \"a\"\n").unwrap_err();
        assert!(e.to_string().contains("twice"), "{e}");
        let e = load("[[machine]]\nid = \"Analog\"\n").unwrap_err();
        assert!(e.to_string().contains("lowercase"), "{e}");
    }

    #[test]
    fn other_keys_are_refused() {
        let e = load("[[machine]]\nid = \"a\"\nname = \"A\"\n").unwrap_err();
        assert!(e.to_string().contains("unknown field"), "{e}");
        let e = load("[uses.dn2]\nvoices = 1\n").unwrap_err();
        assert!(e.to_string().contains("unknown field"), "{e}");
        // one table for all devices, and a device that does not exist
        let e = load("[uses]\nmachine_rows = 1\n").unwrap_err();
        assert!(e.to_string().contains("invalid type"), "{e}");
        let e = load("[uses.dt3]\nmachine_rows = 1\n").unwrap_err();
        assert!(e.to_string().contains("unknown device"), "{e}");
    }

    #[test]
    fn one_hook_name_is_declared_once_for_each_of_disjoint_devices() {
        let shorts: Vec<String> = crate::devdata::all()
            .iter()
            .filter(|d| d.digikit_id.is_some())
            .map(|d| d.short.clone())
            .collect();
        assert!(shorts.len() >= 2, "two runtime devices");
        let hook = |entry: &str, devices: &[&str]| {
            let list: Vec<String> = devices.iter().map(|d| format!("{d:?}")).collect();
            let on = if devices.is_empty() {
                String::new()
            } else {
                format!("devices = [{}]\n", list.join(", "))
            };
            format!("[[hook]]\nname = \"cf.a.hook.x\"\nentry = \"{entry}\"\n{on}")
        };
        let (a, b) = (shorts[0].as_str(), shorts[1].as_str());
        // disjoint device sets: accepted
        let ok = format!("{}{}", hook("e1", &[a]), hook("e2", &[b]));
        assert!(load_service(&ok).is_ok());
        // the same device twice, an entry for every device with one for a device (either order), or every device twice: refused
        for (what, extra) in [
            (
                "same device",
                format!("{}{}", hook("e1", &[a]), hook("e2", &[a])),
            ),
            (
                "a shared device",
                format!("{}{}", hook("e1", &[a, b]), hook("e2", &[b])),
            ),
            (
                "all then one",
                format!("{}{}", hook("e1", &[]), hook("e2", &[b])),
            ),
            (
                "one then all",
                format!("{}{}", hook("e1", &[a]), hook("e2", &[])),
            ),
            (
                "all twice",
                format!("{}{}", hook("e1", &[]), hook("e2", &[])),
            ),
        ] {
            let e = load_service(&extra).unwrap_err();
            assert!(
                e.to_string().contains("declared twice for a common device"),
                "{what}: {e}"
            );
        }
    }

    #[test]
    fn a_service_patch_is_a_name_and_devices_and_a_name_is_a_hook_or_a_patch_never_both() {
        let hook = "[[hook]]\nname = \"cf.a.hook.x\"\nentry = \"e\"\n";
        let patch = |n: &str| format!("[[patch]]\nname = \"{n}\"\n");
        // a patch has a name and, as a hook, devices; nothing else
        assert!(load_service(&patch("cf.a.hook.p")).is_ok());
        let e = load_service("[[patch]]\nname = \"cf.a.hook.p\"\nentry = \"f\"\n").unwrap_err();
        assert!(e.to_string().contains("unknown field"), "{e}");
        let e = load_service(&patch("")).unwrap_err();
        assert!(e.to_string().contains("needs a `name`"), "{e}");
        // the same name twice for every device, or as a hook and a patch
        let e =
            load_service(&format!("{}{}", patch("cf.a.hook.p"), patch("cf.a.hook.p"))).unwrap_err();
        assert!(
            e.to_string().contains("declared twice for a common device"),
            "{e}"
        );
        let e = load_service(&format!("{hook}{}", patch("cf.a.hook.x"))).unwrap_err();
        assert!(e.to_string().contains("also a [[hook]]"), "{e}");
        // a module that is no service has none
        let e = load(&patch("cf.a.hook.p")).unwrap_err();
        assert!(e.to_string().contains("[[patch]]"), "{e}");
        // the loader keeps a bounded number from `init` to the install
        let many: String = (0..=dkneeds::SERVICE_PATCHES_MAX)
            .map(|i| patch(&format!("cf.a.hook.p{i}")))
            .collect();
        let e = load_service(&many).unwrap_err();
        assert!(e.to_string().contains("a service file may take"), "{e}");
        let ok: String = (0..dkneeds::SERVICE_PATCHES_MAX)
            .map(|i| patch(&format!("cf.a.hook.p{i}")))
            .collect();
        assert!(load_service(&ok).is_ok());
    }

    #[test]
    fn a_record_has_a_local_id_and_no_key_field() {
        let e = load("[[record]]\nkind = \"lfo_shape\"\nkey = 7\n").unwrap_err();
        assert!(e.to_string().contains("unknown field"), "{e}");
        let e = load("[[record]]\nkind = \"lfo_shape\"\nid = \"Ramp\"\n").unwrap_err();
        assert!(e.to_string().contains("lowercase"), "{e}");
        let e = load("[[record]]\nkind = \"lfo_shape\"\nid = \"a\"\n[[record]]\nkind = \"lfo_shape\"\nid = \"a\"\n").unwrap_err();
        assert!(e.to_string().contains("declared twice"), "{e}");
        assert!(load("[[record]]\nkind = \"lfo_shape\"\nid = \"ramp-up\"\n").is_ok());
    }

    fn reserved(extra: &str) -> Result<Vec<EntryDef>> {
        let mut m = load(extra)?;
        m.expand_reservations()?;
        Ok(m.entry)
    }

    /// Short names of the devices whose file reserves `limit` rows.
    fn devices_with(limit: &str, at_least: u64) -> Vec<&'static str> {
        crate::devdata::all()
            .iter()
            .filter(|d| d.limit_of(limit).is_some_and(|v| v >= at_least))
            .map(|d| d.short.as_str())
            .collect()
    }

    #[test]
    fn a_reservation_is_one_entry_for_each_row_of_the_device_limit() {
        let devs = devices_with("fx_slots", 1);
        assert!(devs.len() >= 2);
        let list = devs
            .iter()
            .map(|d| format!("\"{d}\""))
            .collect::<Vec<_>>()
            .join(", ");
        let rows = reserved(&format!(
            "[[entry]]\nregistry = \"params\"\nid = \"fp\"\ncount = \"8 * fx_slots\"\ntemplate = 117\ndevices = [{list}]\n\
             [[entry]]\nregistry = \"params\"\nid = \"keep\"\ntemplate = 1\n"
        ))
        .unwrap();
        for dev in devs {
            let mine: Vec<_> = rows
                .iter()
                .filter(|e| e.id.starts_with("fp"))
                .filter(|e| e.devices == [dev])
                .collect();
            let n = 8 * crate::devdata::by_short(dev)
                .unwrap()
                .limit_of("fx_slots")
                .unwrap() as usize;
            assert_eq!(mine.len(), n, "{dev}");
            // numbered in order, the other fields of the line on every row, no count left
            assert!(
                mine.iter()
                    .enumerate()
                    .all(|(k, e)| e.id == format!("fp{k}")
                        && e.count.is_none()
                        && e.fields["template"].as_integer() == Some(117))
            );
        }
        // an entry without a count passes through, in place
        assert_eq!(rows.last().unwrap().id, "keep");
        // a limit of 0 reserves nothing (a device without the feature)
        let none = crate::devdata::all()
            .iter()
            .find(|d| d.limit_of("send_rows") == Some(0))
            .expect("a device without send rows")
            .short
            .clone();
        assert!(reserved(&format!("[[entry]]\nregistry = \"params\"\nid = \"fs\"\ncount = \"send_rows\"\ndevices = [\"{none}\"]\n")).unwrap().is_empty());
    }

    #[test]
    fn a_reservation_needs_devices_known_limits_and_a_count_of_zero_or_more() {
        let dev = devices_with("fx_slots", 1)[0];
        let line = |count: &str, devices: &str| {
            reserved(&format!(
                "[[entry]]\nregistry = \"params\"\nid = \"fp\"\ncount = \"{count}\"\n{devices}"
            ))
            .unwrap_err()
            .to_string()
        };
        assert!(line("fx_slots", "").contains("names no devices"));
        let on = format!("devices = [\"{dev}\"]\n");
        assert!(line("no_such_limit", &on).contains("unknown symbol no_such_limit"));
        assert!(line("fx_slots", "devices = [\"zz9\"]\n").contains("unknown device zz9"));
        assert!(line("fx_slots - 9", &on).contains("negative"));
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod runtime_version_tests {}

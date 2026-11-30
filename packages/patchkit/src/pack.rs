//! Pack one run-time module as a .dkm: the build of its stale objects, the CF object, and for a run-time (dynamic) module its DSP sections for one device. The CLI `pack` and the desktop app's module library call it.

use crate::error::*;
use crate::module::{Library, Module, ModuleKind};
use crate::peer_voice;

/// What `pack_module` takes besides the library and the module id.
#[derive(Debug, Default, Clone)]
pub struct PackOptions {
    /// `--device`: required for a run-time (dynamic) module.
    pub device: Option<String>,
    /// `--name`: the name in the .dkm (default: the module id).
    pub name: Option<String>,
    /// `--trace`: sets the trace bit.
    pub trace: bool,
    /// The committed ports (the registry loaded from the repository's `ports/` folder, or built from the bundle's port texts in the browser): a service whose hooks are not all
    /// `optional` is packed only when each hook has its site on every port of the devices it is for (`port::hooks_missing_on_ports`), so the loader never meets a required hook
    /// that its firmware lacks. A service with such a hook and no ports is refused; `Err` carries why the ports could not be read.
    pub ports: Option<std::result::Result<crate::port::Registry, String>>,
    /// What the module's Workbench declaration adds, for a module that has no folder to read it from (a package in memory: `wasm::workbench_files`).
    pub workbench: Option<WorkbenchPart>,
}

/// The parts of a Workbench declaration that a pack needs besides the compiled objects: the runtime it asks for and its descriptor bytes.
#[derive(Debug, Default, Clone, serde::Deserialize)]
pub struct WorkbenchPart {
    #[serde(default)]
    pub runtime_floor: u32,
    #[serde(default)]
    pub descriptor: Option<Vec<u8>>,
}

impl PackOptions {
    /// `device`, with the committed ports of the repository at `root` for the hook check.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn for_device(root: &std::path::Path, device: &str) -> PackOptions {
        PackOptions {
            device: Some(device.into()),
            ports: Some(crate::port::Registry::from_dir(&root.join("ports")).map_err(|e| e.0)),
            ..Default::default()
        }
    }
}

/// Refuse a service with a required (not `optional`) hook that has no site on a committed port of a device it is for, or whose ports cannot be read. The same rule as
/// `patchkit service-check` (`port::hooks_missing_on_ports`), at the one place every service file passes.
fn check_hook_sites(
    id: &str,
    s: &crate::dkm::Provided,
    module_devices: &[String],
    target_ids: &[String],
    ports: Option<&std::result::Result<crate::port::Registry, String>>,
) -> Result<()> {
    let hooks: Vec<(String, Vec<String>, bool)> = s
        .hooks
        .iter()
        .map(|(name, _, devices)| {
            (
                name.clone(),
                devices.clone(),
                s.optional_hooks.contains(name),
            )
        })
        .collect();
    if hooks.iter().all(|h| h.2) {
        return Ok(());
    }
    let Some(ports) = ports else {
        return Err(err!(
            "{id}: the service has a hook that is not `optional`, and no ports/ folder was given to check that every firmware has its site"
        ));
    };
    let reg = ports
        .as_ref()
        .map_err(|e| err!("{id}: the hook sites cannot be checked: {e}"))?;
    let lines = crate::port::hooks_missing_on_ports(&hooks, module_devices, target_ids, reg);
    if !lines.is_empty() {
        return Err(err!("{id}: {}", lines.join("; ")));
    }
    Ok(())
}

/// A packed module.
pub struct Packed {
    /// The .dkm file.
    pub bytes: Vec<u8>,
    /// The same file, parsed.
    pub dkm: crate::dkm::Dkm,
    name: String,
    cf: Option<crate::dko::Dko>,
    dsp: Option<crate::dko::Dko>,
}

impl Packed {
    /// The address map of the code the loader places: ColdFire symbols, and for a module with a DSP object its `sharc` symbols (empty for a data-only module).
    pub fn addrmap(&self) -> Result<dkaddrmap::AddrMap> {
        crate::addrmap::module_map(
            self.cf.as_ref(),
            self.dsp.as_ref(),
            &self.name,
            &self.dkm.sha256,
        )
    }
}

/// A raw, non-dynamic module whose ColdFire object defines no `dk_module`: it can only be patched into an image (patchkit
/// fixtures such as test/cf-demo), never loaded as a `.dkm`.
pub fn patch_only(m: &Module) -> bool {
    !m.manifest.module.dynamic
        && matches!(m.manifest.module.kind, ModuleKind::Raw)
        && m.objects.iter().find(|o| o.arch == "cf").is_some_and(|o| {
            !o.symbols
                .iter()
                .any(|s| s.name == "dk_module" && s.section.is_some())
        })
}

/// Pack the modules `ids` for `device` in this process: one library for all of them (objects built when stale), or, when that load
/// fails (a module's build failed), one library per module so the failure is that module's and the others still pack. Patch-only
/// modules (`patch_only`) are left out of the result.
#[cfg(not(target_arch = "wasm32"))]
pub fn pack_all(
    root: &std::path::Path,
    ids: &[String],
    device: &str,
) -> Vec<(String, std::result::Result<Packed, String>)> {
    let source = crate::module::LibrarySource::default();
    let opts = PackOptions::for_device(root, device);
    let pack_in = |lib: &Library, id: &String| {
        if lib.get(id).is_some_and(patch_only) {
            return None;
        }
        Some((
            id.clone(),
            pack_module(lib, id, &opts).map_err(|e| e.to_string()),
        ))
    };
    match crate::module::selected_library(root, &source, false, ids, ids) {
        Ok(lib) => ids.iter().filter_map(|id| pack_in(&lib, id)).collect(),
        Err(_) => ids
            .iter()
            .filter_map(|id| {
                match crate::module::selected_library(
                    root,
                    &source,
                    false,
                    std::slice::from_ref(id),
                    std::slice::from_ref(id),
                ) {
                    Ok(lib) => pack_in(&lib, id),
                    Err(e) => Some((id.clone(), Err(e.to_string()))),
                }
            })
            .collect(),
    }
}

/// The object of a service with its firmware references renamed to the import names the port file resolves. An undefined symbol that has an entry in
/// `externs` takes the name of its target (`cf.<name>`, `hook.<hook>.tail|stock|ret|exit|exit.<n>`); an undefined symbol named like a firmware name (`cf.*`: what the
/// `dkfw` crate links) takes `dk_fw_<hash>`. Every other undefined symbol stays an import of the runtime.
pub fn firmware_imports(
    obj: &crate::dko::Dko,
    externs: &std::collections::BTreeMap<String, String>,
) -> Result<crate::dko::Dko> {
    // the ISA record covers the symbol names: check the object as built, then stamp the renamed one
    obj.require_isa_checked()?;
    let defined: std::collections::BTreeSet<&str> = obj
        .symbols
        .iter()
        .filter(|s| s.section.is_some())
        .map(|s| s.name.as_str())
        .collect();
    let map = |n: &str| -> Result<Option<String>> {
        if defined.contains(n) {
            return Ok(None);
        }
        match externs.get(n) {
            Some(t) => crate::fwnames::import_for_target(t).map(Some).ok_or_else(|| {
                Error(format!(
                    "extern {n} = {t:?}: a service names `cf.<name>` or `hook.<hook>.tail|stock|ret|exit|exit.<n>`"
                ))
            }),
            None if n.starts_with("cf.") => Ok(Some(crate::fwnames::fw_import(n))),
            None => Ok(None),
        }
    };
    let mut out = obj.clone();
    let mut seen = std::collections::BTreeSet::new();
    let mut symbols = vec![];
    for s in &obj.symbols {
        let mut s = s.clone();
        if s.section.is_none()
            && let Some(n) = map(&s.name)?
        {
            s.name = n;
        }
        if s.section.is_some() || seen.insert(s.name.clone()) {
            symbols.push(s);
        }
    }
    out.symbols = symbols;
    for r in &mut out.relocs {
        if let Some(n) = map(&r.symbol)? {
            r.symbol = n;
        }
    }
    out.stamp_isa();
    Ok(out)
}

/// Scope entries to the selected ColdFire object. The common object still
/// carries every entry shared by its targets, so those packs remain identical.
fn scope_cf_entries(
    service: &mut crate::dkm::Provided,
    selected: Option<&str>,
    overrides: impl Fn(&str) -> bool,
) {
    let applies = |devices: &[String]| {
        devices.is_empty()
            || match selected {
                Some(device) => devices.iter().any(|d| d == device),
                None => devices.iter().any(|d| !overrides(d)),
            }
    };
    service.hooks.retain(|(_, _, d)| applies(d));
    service.fills.retain(|(_, _, d)| applies(d));
    service.patches.retain(|(_, d)| applies(d));
}

/// An object placed in the peer CPU's processor section: a machine voice.
fn is_peer_place(place: &str) -> bool {
    place == peer_voice::PLACE
}

/// The runtime that Workbench queries need: a module with a `workbench/*.proto` declares queries.
fn queries_floor(dir: &std::path::Path) -> u32 {
    let declares = std::fs::read_dir(dir.join("workbench")).is_ok_and(|entries| {
        entries
            .flatten()
            .any(|e| e.path().extension().is_some_and(|x| x == "proto"))
    });
    if declares {
        crate::sdkgen::workbench_queries_runtime()
    } else {
        0
    }
}

/// Packs the objects of module `id` as they are in memory in `lib`.
pub fn pack_module(lib: &Library, id: &str, o: &PackOptions) -> Result<Packed> {
    let m = lib
        .get(id)
        .ok_or_else(|| Error(format!("no module {id}")))?;
    let objects = || m.objects.iter().zip(&m.manifest.object);
    let dynamic = m.manifest.module.dynamic;
    if !dynamic && objects().any(|(_, r)| is_peer_place(&r.place)) {
        return Err(err!(
            "{id}: a peer renderer or voice belongs to a run-time machine"
        ));
    }
    let service = m.manifest.module.service.is_some();
    let has_override = |device: &str| {
        objects().any(|(obj, r)| obj.arch == "cf" && r.devices.iter().any(|d| d == device))
    };
    let override_cf = service && o.device.as_deref().is_some_and(has_override);
    let cf: Vec<_> = objects()
        .filter(|(obj, r)| {
            obj.arch == "cf"
                && !is_peer_place(&r.place)
                && if service {
                    if override_cf {
                        o.device.as_ref().is_some_and(|dev| r.devices.contains(dev))
                    } else {
                        r.devices.is_empty()
                    }
                } else {
                    o.device
                        .as_ref()
                        .is_none_or(|dev| r.devices.is_empty() || r.devices.contains(dev))
                }
        })
        .collect();
    if cf.len() > 1 || (cf.is_empty() && !dynamic) {
        return Err(Error(format!(
            "{id} has {} ColdFire objects; a .dkm packs exactly one",
            cf.len()
        )));
    }
    let mut opts = crate::dkm::Options {
        name: o.name.clone().unwrap_or_else(|| id.to_string()),
        version: crate::dkm::parse_version(&m.manifest.module.version)?,
        trace: o.trace,
        stereo: false,
        gate: false,
        service: crate::module::service_of(m)?,
        payloads: m.payloads.clone(),
    };
    // a DSP fill is built from the DSP object of this device and is left out of the file of the others; a ColdFire fill keeps its device mask
    opts.service = opts.service.take().map(|mut service| {
        let selected = o.device.as_deref().filter(|_| override_cf);
        scope_cf_entries(&mut service, selected, has_override);
        match &o.device {
            Some(dev) => service.for_device(dev),
            None => service,
        }
    });
    if let Some(s) = &opts.service {
        let target_ids: Vec<String> = m
            .manifest
            .targets
            .keys()
            .chain(m.manifest.module.ports.iter())
            .cloned()
            .collect();
        let devices = crate::port::target_devices(target_ids.iter().map(String::as_str));
        check_hook_sites(id, s, &devices, &target_ids, o.ports.as_ref())?;
    }

    // a run-time module declares in `init`: `[[machine]]`/`[[fx]]` in module.toml; the table at 0x90 is the keys table
    let mut dsp: Vec<u8> = vec![];
    let mut dsp_obj = None;
    let reg = if dynamic {
        let dev = o.device.clone().ok_or_else(|| {
            Error(format!(
                "a run-time module needs --device {}",
                crate::devdata::short_list()
            ))
        })?;
        let ports = &m.manifest.module.ports;
        if !m.manifest.module.builds_for(&dev) {
            return Err(Error(format!(
                "{id} is not built for {dev}: its ports are {}",
                ports.join(", ")
            )));
        }
        let selected =
            || objects().filter(|(_, r)| r.devices.is_empty() || r.devices.contains(&dev));
        let peer: Vec<_> = selected()
            .filter(|(_, r)| is_peer_place(&r.place))
            .collect();
        let sharc: Vec<_> = selected()
            .filter(|(o, r)| o.arch == "sharc" && !is_peer_place(&r.place))
            .collect();
        if sharc.len() > 1 {
            return Err(Error(format!(
                "{id} has {} DSP objects for {dev}; a .dkm packs one",
                sharc.len()
            )));
        }
        if peer.len() > 1 || (!peer.is_empty() && !sharc.is_empty()) {
            return Err(err!("{id}: {dev} needs exactly one renderer backend"));
        }
        let s = if let Some((obj, r)) = peer.first() {
            if r.devices.is_empty() || cf.len() != 1 {
                return Err(err!(
                    "{id}: a peer renderer needs explicit devices and one MAIN ColdFire object"
                ));
            }
            peer_voice::sections(m, &opts.name, &dev, obj)?
        } else {
            dsp_obj = sharc.first().map(|(o, _)| (*o).clone());
            crate::major3::sections(m, &opts.name, &dev, sharc.first().map(|(o, _)| *o))?
        };
        opts.stereo = s.stereo;
        opts.gate = s.gate;
        dsp = s.dsp;
        s.keys
    } else {
        vec![]
    };
    // a service may carry DSP code (its dispatch code behind the hook stubs of the image): one DSP object for the device, packed as a section without voices or effects.
    // The fills of DSP slots take the byte offset of their entry in that image.
    if !dynamic && m.manifest.module.role == Some(crate::module::ModuleRole::Service) {
        let any_sharc = m.objects.iter().any(|x| x.arch == "sharc");
        if any_sharc {
            let dev = o.device.clone().ok_or_else(|| {
                Error(format!(
                    "{id} has a DSP object: pack it with --device {}",
                    crate::devdata::short_list()
                ))
            })?;
            let sharc: Vec<_> = m
                .objects
                .iter()
                .zip(&m.manifest.object)
                .filter(|(x, r)| {
                    x.arch == "sharc"
                        && (r.devices.is_empty() || r.devices.iter().any(|d| *d == dev))
                })
                .collect();
            if sharc.len() > 1 {
                return Err(Error(format!(
                    "{id} has {} DSP objects for {dev}; a service file packs one",
                    sharc.len()
                )));
            }
            if let Some((obj, _)) = sharc.first() {
                dsp = crate::dkmdsp::pack_with_gate(
                    obj,
                    crate::register::device_id(&dev)?,
                    &[],
                    &[],
                    None,
                )?
                .0;
                if let Some(s) = opts.service.as_mut() {
                    let names: Vec<&str> = s.dsp_fills.iter().map(|f| f.entry.as_str()).collect();
                    let at = crate::dkmdsp::text_entries(obj, &names)?;
                    for (f, off) in s.dsp_fills.iter_mut().zip(at) {
                        f.offset = Some(off);
                    }
                }
                dsp_obj = Some((*obj).clone());
            }
        }
    }
    // a service file names firmware through import names that the runtime resolves from the port file (`fwnames::import_for_target`)
    let service_obj = match cf.first() {
        Some((dko, r)) if m.manifest.module.role == Some(crate::module::ModuleRole::Service) => {
            Some(firmware_imports(dko, &r.externs)?)
        }
        _ => None,
    };
    // a content module (not `core`: patched in, ours) never touches the protected windows of a device it is built for
    if m.manifest.module.category != "core"
        && let Some((dko, _)) = cf.first()
    {
        let devs = crate::devdata::all()
            .iter()
            .filter(|d| m.manifest.module.builds_for(&d.short));
        let descriptor = if let Some(w) = &o.workbench {
            w.descriptor.clone()
        } else if m.dir.as_os_str().is_empty() {
            None
        } else {
            crate::build::workbench_descriptor(&m.dir)?
        };
        crate::protect::check(
            id,
            dko,
            &crate::protect::windows_of(devs),
            descriptor.as_deref(),
        )?;
    }
    // a module without a directory (built from parts) has no `workbench.toml` unless its files gave a `workbench` part
    let runtime_floor = if let Some(w) = &o.workbench {
        w.runtime_floor
    } else if m.dir.as_os_str().is_empty() {
        0
    } else {
        crate::build::workbench_runtime_floor(&m.dir)?.max(queries_floor(&m.dir))
    };
    let bytes = crate::dkm::pack_keys_with_declared(
        service_obj.as_ref().or(cf.first().map(|c| c.0)),
        &reg,
        &dsp,
        &opts,
        &crate::dkm::Declared {
            service_imports: &m.manifest.service_imports,
            runtime_floor,
        },
    )?;
    let dkm = crate::dkm::Dkm::parse(&bytes)?;
    Ok(Packed {
        bytes,
        dkm,
        name: opts.name,
        cf: service_obj.or(cf.first().map(|c| c.0.clone())),
        dsp: dsp_obj,
    })
}

#[cfg(test)]
mod tests {

    fn service(hooks: &[(&str, bool)]) -> crate::dkm::Provided {
        crate::dkm::Provided {
            service: "svc-test".into(),
            callback_order: None,
            exports: vec![],
            hooks: hooks
                .iter()
                .map(|(n, _)| (n.to_string(), "f".to_string(), vec![]))
                .collect(),
            optional_hooks: hooks
                .iter()
                .filter(|(_, o)| *o)
                .map(|(n, _)| n.to_string())
                .collect(),
            patches: vec![],
            fills: vec![],
            dsp_fills: vec![],
        }
    }

    /// The packer is the first owner of the hook-site rule: a required hook with no site on a committed port of its devices is refused with the port named, an optional one
    /// is packed, and a required hook with no ports folder to check it is refused too.
    #[test]
    fn a_required_hook_the_ports_lack_is_refused_when_packing_and_an_optional_one_is_not() {
        let ports_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ports");
        let ports = crate::port::Registry::from_dir(&ports_dir).map_err(|e| e.0);
        let wave3 = "cf.lfo.hook.wave_name3";
        let both = crate::port::target_devices([]);
        let e = check_hook_sites(
            "t/lfo",
            &service(&[(wave3, false)]),
            &both,
            &[],
            Some(&ports),
        )
        .unwrap_err()
        .0;
        assert!(
            e.contains("has no site on the port") && e.contains("optional"),
            "{e}"
        );
        assert!(
            check_hook_sites(
                "t/lfo",
                &service(&[(wave3, true)]),
                &both,
                &[],
                Some(&ports)
            )
            .is_ok()
        );
        // a hook that every runtime port has, and no hook at all
        let mut limited = service(&[("cf.lfo.hook.wave_name", false)]);
        let reg = ports.as_ref().unwrap();
        limited.hooks[0].2 = reg
            .ports
            .iter()
            .filter(|p| p.hook("cf.lfo.hook.wave_name").is_some())
            .map(|p| p.port.device.clone())
            .collect();
        let r = check_hook_sites("t/lfo", &limited, &both, &[], Some(&ports));
        assert!(r.is_ok(), "limited to the devices that have it: {r:?}");
        assert!(check_hook_sites("t/none", &service(&[]), &both, &[], None).is_ok());
        let e = check_hook_sites("t/lfo", &service(&[(wave3, false)]), &both, &[], None)
            .unwrap_err()
            .0;
        assert!(e.contains("no ports/ folder"), "{e}");
        let missing = crate::port::Registry::from_dir(&ports_dir.join("nowhere")).map_err(|e| e.0);
        let e = check_hook_sites(
            "t/lfo",
            &service(&[(wave3, false)]),
            &both,
            &[],
            Some(&missing),
        )
        .unwrap_err()
        .0;
        assert!(e.contains("cannot be checked"), "{e}");
        // an optional hook needs no ports at all
        assert!(check_hook_sites("t/lfo", &service(&[(wave3, true)]), &both, &[], None).is_ok());
    }
    use super::*;
    use crate::dko::{Dko, FORMAT};

    #[test]
    fn shared_service_keeps_shared_hooks_but_not_hooks_exclusive_to_an_override() {
        let hook = |name: &str, dev: &[&str]| {
            (
                name.into(),
                name.into(),
                dev.iter().map(|s| (*s).into()).collect(),
            )
        };
        let source = crate::dkm::Provided {
            service: "svc".into(),
            callback_order: None,
            exports: vec![],
            optional_hooks: vec![],
            hooks: vec![
                hook("all", &[]),
                hook("common", &["first", "second"]),
                hook("override", &["third"]),
            ],
            fills: vec![],
            dsp_fills: vec![],
            patches: vec![],
        };
        let names = |s: crate::dkm::Provided| s.hooks.into_iter().map(|h| h.0).collect::<Vec<_>>();
        let mut default = source.clone();
        scope_cf_entries(&mut default, None, |d| d == "third");
        assert_eq!(names(default), ["all", "common"]);
        let mut specialized = source;
        scope_cf_entries(&mut specialized, Some("third"), |d| d == "third");
        assert_eq!(names(specialized), ["all", "override"]);
    }

    const HEAD: &str = "[module]\nid = \"test/pk\"\nversion = \"0.1.0\"\nname = \"PK\"\ncategory = \"test\"\ntype = \"raw\"\nauthor = \"digikit\"\nstatus = \"experimental\"\nsummary = \"s\"\n";

    /// An object of `arch` with no code: `pack_module` looks at the architecture before it reads anything else.
    fn dko(arch: &str) -> String {
        let o = Dko {
            format: FORMAT,
            arch: arch.into(),
            source_sha256: "0".repeat(64),
            toolchain: Default::default(),
            sections: vec![],
            symbols: vec![],
            relocs: vec![],
        };
        serde_json::to_string(&o).unwrap()
    }

    /// A library of one module `test/pk` with the `[module]` keys `keys` and the objects `(arch, path)` in this order.
    fn library(keys: &str, objects: &[(&str, &str)]) -> Library {
        let mut text = format!("{HEAD}{keys}");
        for (_, path) in objects {
            text.push_str(&format!(
                "[[object]]\npath = \"{path}\"\nplace = \"cf.expansion\"\n"
            ));
        }
        let arch_of = |path: &str| {
            objects
                .iter()
                .find(|(_, p)| *p == path)
                .map(|(a, _)| *a)
                .unwrap()
        };
        let m = Module::from_parts(&text, &|p| Ok(dko(arch_of(p)))).unwrap();
        Library { modules: vec![m] }
    }

    fn refused(lib: &Library, device: Option<&str>) -> String {
        let o = PackOptions {
            device: device.map(String::from),
            ..Default::default()
        };
        match pack_module(lib, "test/pk", &o) {
            Ok(_) => panic!("the module must be refused"),
            Err(e) => e.0,
        }
    }

    #[test]
    fn a_module_with_two_coldfire_objects_or_none_is_refused() {
        let lib = library("", &[("cf", "a.dko.json"), ("cf", "b.dko.json")]);
        assert!(refused(&lib, None).contains("2 ColdFire objects"));
        // a module that is not dynamic and has none is refused the same way
        let lib = library("", &[("sharc", "d.dko.json")]);
        assert!(refused(&lib, None).contains("0 ColdFire objects"));
    }

    #[test]
    fn a_run_time_module_needs_a_device_that_its_ports_include() {
        let keys = "dynamic = true\nports = [\"dt2-1.17\"]\n";
        let lib = library(keys, &[("cf", "a.dko.json")]);
        assert!(refused(&lib, None).contains("needs --device"));
        let e = refused(&lib, Some("dn2"));
        assert!(
            e.contains("is not built for dn2") && e.contains("dt2-1.17"),
            "{e}"
        );
    }

    #[test]
    fn a_run_time_module_with_two_dsp_objects_for_the_device_is_refused() {
        let keys = "dynamic = true\n";
        let lib = library(
            keys,
            &[
                ("cf", "a.dko.json"),
                ("sharc", "d1.dko.json"),
                ("sharc", "d2.dko.json"),
            ],
        );
        assert!(refused(&lib, Some("dt2")).contains("2 DSP objects for dt2"));
    }

    /// A dynamic module of one ColdFire object and the DSP-side objects `(arch, place, requires)`, each with its own `requires` line.
    fn requiring(objects: &[(&str, &str, &str)]) -> Library {
        let mut text = format!("{HEAD}dynamic = true\n");
        text.push_str("[[object]]\npath = \"cf.dko.json\"\nplace = \"cf.expansion\"\n");
        for (i, (_, place, requires)) in objects.iter().enumerate() {
            text.push_str(&format!(
                "[[object]]\npath = \"d{i}.dko.json\"\nplace = \"{place}\"\nrequires = {requires}\n"
            ));
        }
        let arch_of = |path: &str| match path {
            "cf.dko.json" => "cf",
            p => objects[p[1..p.find('.').unwrap()].parse::<usize>().unwrap()].0,
        };
        let m = Module::from_parts(&text, &|p| Ok(dko(arch_of(p)))).unwrap();
        Library { modules: vec![m] }
    }

    #[test]
    fn an_object_that_requires_a_dsp_is_packed_only_for_the_devices_that_have_it() {
        let having = |dsp: &str| {
            crate::devdata::all()
                .iter()
                .find(|d| d.identity.capabilities.dsp == dsp)
                .map(|d| d.short.clone())
                .unwrap()
        };
        let (sharc, peer) = (having("sharc"), having("peer"));
        // both objects require the SHARC: a SHARC device has two DSP objects
        let both = requiring(&[
            ("sharc", "dsp.l2", "{ dsp = \"sharc\" }"),
            ("sharc", "dsp.l2", "{ dsp = \"sharc\" }"),
        ]);
        assert!(refused(&both, Some(&sharc)).contains(&format!("2 DSP objects for {sharc}")));
        // a SHARC object and a peer voice: each device selects one of them (its pack fails later, on the empty object, not on the selection)
        let split = requiring(&[
            ("sharc", "dsp.l2", "{ dsp = \"sharc\" }"),
            ("cf", "peer.voice", "{ dsp = \"peer\" }"),
        ]);
        for device in [sharc, peer] {
            let e = refused(&split, Some(&device));
            assert!(
                !e.contains("DSP objects") && !e.contains("renderer backend"),
                "{device}: {e}"
            );
        }
    }

    #[test]
    fn an_unknown_module_id_is_an_error_of_pack_module_and_an_error_entry_of_pack_all() {
        let e = match pack_module(&Library::default(), "test/nope", &PackOptions::default()) {
            Ok(_) => panic!("no such module"),
            Err(e) => e.0,
        };
        assert!(e.contains("no module test/nope"), "{e}");
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let packed = pack_all(&root, &["test/nope".to_string()], "dt2");
        assert_eq!(packed.len(), 1);
        assert_eq!(packed[0].0, "test/nope");
        assert!(packed[0].1.is_err());
    }

    #[test]
    fn a_content_module_with_a_protected_address_is_refused_and_a_core_module_is_not_checked() {
        // move.l #0xFC05C034,A0 (the flash controller of every device file) as the only code
        let code = [0x20u8, 0x7c, 0xfc, 0x05, 0xc0, 0x34];
        let o = Dko {
            format: FORMAT,
            arch: "cf".into(),
            source_sha256: "0".repeat(64),
            toolchain: Default::default(),
            sections: vec![crate::dko::DkoSection {
                name: ".text".into(),
                kind: "text".into(),
                align: 4,
                size: code.len() as u32,
                hex: crate::error::hex(&code),
            }],
            symbols: vec![],
            relocs: vec![],
        };
        let json = serde_json::to_string(&o).unwrap();
        let build = |head: &str| {
            let text =
                format!("{head}[[object]]\npath = \"a.dko.json\"\nplace = \"cf.expansion\"\n");
            Library {
                modules: vec![Module::from_parts(&text, &|_| Ok(json.clone())).unwrap()],
            }
        };
        let e = refused(&build(HEAD), None);
        assert!(
            e.contains("protected window") && e.contains("0xfc05c034"),
            "{e}"
        );
        // MAIN-side code holding the FlexBus window address is refused too (a peer voice may hold it: see peer_voice tests)
        let flexbus = [0x20u8, 0x7c, 0x10, 0x00, 0x00, 0x00];
        let mut o2: Dko = serde_json::from_str(&json).unwrap();
        o2.sections[0].hex = crate::error::hex(&flexbus);
        let json2 = serde_json::to_string(&o2).unwrap();
        let text2 = format!("{HEAD}[[object]]\npath = \"a.dko.json\"\nplace = \"cf.expansion\"\n");
        let lib2 = Library {
            modules: vec![Module::from_parts(&text2, &|_| Ok(json2.clone())).unwrap()],
        };
        let e = refused(&lib2, None);
        assert!(
            e.contains("protected window") && e.contains("0x10000000"),
            "{e}"
        );
        // category "core": not checked here, so the next refusal is the ISA record
        let core = format!(
            "{}role = \"runtime\"\n",
            HEAD.replace("category = \"test\"", "category = \"core\"")
        );
        let e = refused(&build(&core), None);
        assert!(!e.contains("protected window"), "{e}");
    }
}

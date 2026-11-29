//! Run the actual stock reader entry points with the opt-in reservation applied by patchkit.
// device-literals: allow
use super::*;
use coldfire::{Bus, BusError, Cpu};
use dkrt_abi::mem::FwMem;
use dkrt_svc_rows::{rows_info::w, write_param_row};
use std::cell::RefCell;
use std::collections::BTreeMap;

const STOCK: &str = "Syntakt_OS1.42.syx";

pub(super) struct Memory<'a> {
    pub(super) image: &'a Main,
    pub(super) overlay: BTreeMap<u32, u8>,
}

impl Bus for Memory<'_> {
    fn read8(&mut self, addr: u32) -> Result<u8, BusError> {
        self.overlay
            .get(&addr)
            .copied()
            .or_else(|| self.image.slice(addr, 1).map(|b| b[0]))
            .ok_or(BusError { addr, write: false })
    }

    fn read16(&mut self, addr: u32) -> Result<u16, BusError> {
        Ok(u16::from_be_bytes([
            self.read8(addr)?,
            self.read8(addr + 1)?,
        ]))
    }

    fn read32(&mut self, addr: u32) -> Result<u32, BusError> {
        Ok(u32::from(self.read16(addr)?) << 16 | u32::from(self.read16(addr + 2)?))
    }

    fn write8(&mut self, addr: u32, value: u8) -> Result<(), BusError> {
        self.overlay.insert(addr, value);
        Ok(())
    }

    fn write16(&mut self, addr: u32, value: u16) -> Result<(), BusError> {
        let [hi, lo] = value.to_be_bytes();
        self.write8(addr, hi)?;
        self.write8(addr + 1, lo)
    }

    fn write32(&mut self, addr: u32, value: u32) -> Result<(), BusError> {
        self.write16(addr, (value >> 16) as u16)?;
        self.write16(addr + 2, value as u16)
    }
}

/// The return address of a called routine: running to it ends a call.
pub(super) const END: u32 = 0x4700_0000;

impl Memory<'_> {
    pub(super) fn call(&mut self, entry: u32, arg: u32, a0: u32) -> u32 {
        self.call_with_args(entry, &[arg], a0)
    }

    fn call_with_args(&mut self, entry: u32, args: &[u32], a0: u32) -> u32 {
        self.call_regs(entry, args, &[(0, a0)], &[]).d[0]
    }

    /// Run the code at ENTRY on the ColdFire core with ARGS on the stack and the registers `a` (address) and `d` (data) set, until it returns: the registers then.
    pub(super) fn call_regs(
        &mut self,
        entry: u32,
        args: &[u32],
        a: &[(usize, u32)],
        d: &[(usize, u32)],
    ) -> Cpu {
        self.run(entry, END, args, a, d)
    }

    /// Run from ENTRY until the pc is STOP (the stack holds ARGS above a return address of END).
    pub(super) fn run(
        &mut self,
        entry: u32,
        stop: u32,
        args: &[u32],
        a: &[(usize, u32)],
        d: &[(usize, u32)],
    ) -> Cpu {
        const STACK: u32 = END + 0x1000;
        self.write32(STACK, END).unwrap();
        for (i, &arg) in args.iter().enumerate() {
            self.write32(STACK + 4 + 4 * i as u32, arg).unwrap();
        }
        let mut cpu = Cpu::new();
        cpu.pc = entry;
        cpu.sr = 0x2700;
        for &(i, v) in a {
            cpu.a[i] = v;
        }
        for &(i, v) in d {
            cpu.d[i] = v;
        }
        cpu.a[7] = STACK;
        for _ in 0..512 {
            if cpu.pc == stop {
                return cpu;
            }
            let pc = cpu.pc;
            cpu.step(self).unwrap_or_else(|e| panic!("{pc:#x}: {e:?}"));
            assert_eq!(cpu.last_exception, None, "{pc:#x}");
        }
        panic!("reader {entry:#x} did not return");
    }
}

struct ServiceMemory<'a, 'image>(RefCell<&'a mut Memory<'image>>);

impl FwMem for ServiceMemory<'_, '_> {
    unsafe fn rd(&self, a: u32) -> u32 {
        self.0.borrow_mut().read32(a).unwrap()
    }

    unsafe fn wr(&self, a: u32, v: u32) {
        self.0.borrow_mut().write32(a, v).unwrap();
    }
}

#[test]
fn peer_rows_reach_the_patched_firmware_readers_without_changing_stock_fallbacks() {
    let Some(raw) = image(STOCK) else { return };
    let Some(mut lib) = library(vec![]) else {
        return;
    };
    lib.lower(&patchkit::typed::Models::from_dir(&root().join("devices")).unwrap())
        .unwrap();
    let stock = Firmware::parse(&raw).unwrap();
    let registry = registry();
    let port = registry.find(&stock.syx_sha256).unwrap();
    let at = |name: &str| port.anchor(name).unwrap().addr as u32;
    let device = patchkit::devdata::by_syx_id(stock.device_id).unwrap();
    for set in ["device", "emulator-peer"] {
        let normal = lib.with_requires(device.patch_set(set).unwrap()).unwrap().0;
        assert!(!normal.iter().any(|name| name == "core/rows"));
    }
    let set = device.patch_set("emulator").unwrap();
    let ids = lib.with_requires(set).unwrap().0;
    let applied = apply::apply_with(
        &raw,
        &registry,
        &lib,
        &ids,
        Options {
            flash_cap: false,
            ..Options::default()
        },
    )
    .unwrap();
    let p = plan(&applied);
    let params = reg(&p, "params");
    let machines = reg(&p, "machines");
    let first = |r: &serde_json::Value| r["first"].as_u64().unwrap() as u32;
    let after = |r: &serde_json::Value| first(r) + r["count"].as_u64().unwrap() as u32;
    let code = first(params);
    let machine = first(machines);
    let native = stock.section(3).unwrap();
    let stock_main = Main {
        data: native.data.clone(),
        base: native.dest,
        segs: vec![],
    };
    let main = Main::new(&applied.syx, native.data.len());
    let mut before = Memory {
        image: &stock_main,
        overlay: BTreeMap::new(),
    };
    let mut mem = Memory {
        image: &main,
        overlay: BTreeMap::new(),
    };
    let descriptor = at("cf.machine.fn.dispatch");
    let row = mem.call(descriptor, machine, 0);
    assert_eq!(u64::from(row), machines["addr"].as_u64().unwrap());
    assert_eq!(
        mem.call(descriptor, machine - 1, 0),
        before.call(descriptor, machine - 1, 0)
    );
    assert_eq!(
        mem.call(descriptor, after(machines), 0),
        before.call(descriptor, after(machines), 0)
    );

    let table = section(&p, "pf_table");
    let stride = 52;
    let copy = table["addr"].as_u64().unwrap() as u32;
    let bytes = table["copied"].as_u64().unwrap() as usize;
    assert_eq!(
        main.read(copy, bytes),
        stock_main.read(at("cf.param.data.descriptor_table"), bytes)
    );
    let slot = at("cf.param.site.descriptor.direct.0");
    let owner = at("cf.param.site.descriptor.direct.1");
    let range = at("cf.param.fn.descriptor.range");
    let class = at("cf.param.fn.value_class");
    let template = mem
        .read32(params["addr"].as_u64().unwrap() as u32 + 8)
        .unwrap();
    let layout = applied
        .plan
        .info
        .iter()
        .find(|entry| entry.name == "rows_info")
        .unwrap();
    let info = main.u32s(layout.addr as u32, w::WORDS);
    assert_eq!(info[w::PF_SIZE], stride);
    let short_label = at("cf.param.site.syn_table.lt.1") - 4;
    let is_sound = at("cf.param.site.syn_table.le.browser_sound_owner") - 6;
    let neighbor = copy + (code + 1) * stride;
    let neighbor_owner = mem.read32(neighbor).unwrap();
    const SHORT_LABEL: u32 = 0x4700_3000;
    unsafe {
        write_param_row(
            &ServiceMemory(RefCell::new(&mut mem)),
            info.as_ptr(),
            code,
            template,
            7,
            0,
            0xf00,
            0x500,
            0,
            SHORT_LABEL,
        );
    }
    assert_eq!(mem.read32(neighbor).unwrap(), neighbor_owner);
    // knob position 7 is table index 26 (the 8th SYN knob: devices/syntakt.toml [modules.frame])
    assert_eq!(mem.call(slot, code, 0), 26);
    assert_eq!(mem.call_with_args(short_label, &[0, code], 0), SHORT_LABEL);
    assert_eq!(
        mem.call_with_args(short_label, &[0, after(params)], 0),
        before.call_with_args(short_label, &[0, after(params)], 0)
    );
    assert_eq!(
        mem.call(is_sound, code, 0),
        before.call(is_sound, template, 0)
    );
    assert_eq!(mem.call(owner, code, 0), before.call(owner, template, 0));
    assert_eq!(mem.call(class, code, 0), before.call(class, template, 0));
    assert_eq!(mem.call(slot, template, 0), before.call(slot, template, 0));
    assert_eq!(
        mem.call(slot, after(params), 0),
        before.call(slot, after(params), 0)
    );
    assert_eq!(
        mem.call(class, after(params), 0),
        before.call(class, after(params), 0)
    );
    const RESULT: u32 = 0x4700_2000;
    mem.call(range, code, RESULT);
    assert_eq!(
        [0, 4, 8].map(|off| mem.read32(RESULT + off).unwrap()),
        [0, 0xf00, 0x500]
    );
}

#[test]
fn the_packed_machines_service_exposes_the_resident_picker_only_on_the_peer() {
    use dkneeds::keys::{Keys, name_hash};
    use patchkit::pack::{PackOptions, pack_module};

    let Some(lib) = library(vec![]) else { return };
    let provider = "core/services/machines";
    let pack = |device: &str| {
        pack_module(
            &lib,
            provider,
            &PackOptions {
                device: Some(device.into()),
                ..PackOptions::default()
            },
        )
        .unwrap()
        .dkm
    };
    let peer = pack("st");
    let selector = name_hash("peer_picker");
    let keys = Keys::parse(&peer.register).unwrap();
    assert!(keys.slots().any(|slot| slot.id == selector));
    assert_eq!(
        keys.hooks().count(),
        0,
        "peer owns no stock SHARC page hooks"
    );
    assert!(peer.dsp.is_empty());
    for device in ["dt2", "dn2"] {
        let stock = pack(device);
        let keys = Keys::parse(&stock.register).unwrap();
        assert!(!keys.slots().any(|slot| slot.id == selector));
        assert!(!stock.dsp.is_empty());
    }
}

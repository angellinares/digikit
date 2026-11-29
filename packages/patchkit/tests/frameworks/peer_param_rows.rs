//! `core/rows` on the peer-CPU device's real image: the whole parameter descriptor table relocated to the expansion region with the run-time rows appended, every reader repointed and bounded,
//! and the hooks of the readers that index a table by machine id. What the patch writes is read back from the patched MAIN OS, and the readers run on the ColdFire core.
// device-literals: allow
use super::peer_rows::{END, Memory};
use super::*;
use coldfire::Bus;
use dkrt_svc_rows::rows_info::w;
use std::collections::BTreeMap;

const STOCK: &str = "Syntakt_OS1.42.syx";
const STOCK_ROWS: u32 = 505;
/// The parameter rows devices/syntakt.toml reserves.
const RUN_TIME_ROWS: u32 = 16;
const ROW: u32 = 52;
const STOCK_TYPES: u32 = 45;
const FIRST_TYPE: u32 = 64;
const TYPES: u32 = 8;
/// The nine references that fix a later stock row: they stay on the flash table.
const FIXED_REFS: [u32; 9] = [
    0x40039510, 0x40039524, 0x40039538, 0x40039958, 0x4003996c, 0x40039980, 0x4003a68a, 0x4003a6a0,
    0x4003a6b6,
];

struct Patched {
    applied: Applied,
    stock: Main,
}

fn patched() -> Option<Patched> {
    let raw = image(STOCK)?;
    let mut lib = library(vec![])?;
    lib.lower(&patchkit::typed::Models::from_dir(&root().join("devices")).unwrap())
        .unwrap();
    let applied = apply_rows(&raw, &lib).unwrap();
    let stock = Firmware::parse(&raw).unwrap();
    let native = stock.section(3).unwrap();
    Some(Patched {
        applied,
        stock: Main {
            data: native.data.clone(),
            base: native.dest,
            segs: vec![],
        },
    })
}

fn apply_rows(raw: &[u8], lib: &Library) -> patchkit::Result<Applied> {
    let stock = Firmware::parse(raw).unwrap();
    let device = patchkit::devdata::by_syx_id(stock.device_id).unwrap();
    let ids = lib
        .with_requires(device.patch_set("emulator").unwrap())
        .unwrap()
        .0;
    apply::apply_with(
        raw,
        &registry(),
        lib,
        &ids,
        Options {
            flash_cap: false,
            ..Options::default()
        },
    )
}

/// `cmpi.l`/`cmpa.l #N` of the stock row count (or one less) that clamps a code: the clamp compares of the stock image, found by their bytes alone (the same shape the port rule looks for).
fn stock_bounds(stock: &Main, count: u32) -> Vec<u32> {
    let end = (stock.data.len() - 8) & !1;
    let mut out = vec![];
    for o in (0..end).step_by(2) {
        let op = u16::from_be_bytes([stock.data[o], stock.data[o + 1]]);
        if (op & 0xfff8) != 0x0c80 && (op & 0xf1ff) != 0xb1fc {
            continue;
        }
        let imm = u32::from_be_bytes(stock.data[o + 2..o + 6].try_into().unwrap());
        if (imm == count || imm == count - 1)
            && [0x54, 0x55, 0x62, 0x63].contains(&stock.data[o + 6])
        {
            out.push(stock.base + o as u32);
        }
    }
    out
}

/// Every 32-bit word of the stock code that is an operand pointing into the first row of the table.
fn stock_refs(stock: &Main, table: u32) -> Vec<u32> {
    let mut out = vec![];
    let end = table.checked_sub(stock.base).unwrap() as usize;
    for o in (2..end - 4).step_by(2) {
        let v = u32::from_be_bytes(stock.data[o..o + 4].try_into().unwrap());
        let prev = u16::from_be_bytes([stock.data[o - 2], stock.data[o - 1]]);
        let operand = (prev & 0x3f) == 0x39 || (prev & 0x3f) == 0x3c || (prev & 0xfff8) == 0x0680;
        if v >= table && v < table + 52 * STOCK_ROWS && operand {
            out.push(stock.base + o as u32);
        }
    }
    out
}

#[test]
fn the_descriptor_table_copy_has_the_stock_rows_and_the_run_time_rows_and_every_reader_follows_it()
{
    let Some(Patched { applied, stock }) = patched() else {
        return;
    };
    let registry = registry();
    let raw = image(STOCK).unwrap();
    let port = registry
        .find(&Firmware::parse(&raw).unwrap().syx_sha256)
        .unwrap();
    let at = |name: &str| port.anchor(name).unwrap().addr as u32;
    let p = plan(&applied);
    let main = Main::new(&applied.syx, stock.data.len());
    let table = at("cf.param.data.descriptor_table");

    // the copy: the stock rows byte for byte, then the run-time rows, inside the expansion region
    let copy = section(&p, "pf_table");
    let base = copy["addr"].as_u64().unwrap() as u32;
    assert_eq!(copy["copied"], STOCK_ROWS * ROW);
    assert_eq!(copy["bytes"], (STOCK_ROWS + RUN_TIME_ROWS) * ROW);
    assert_eq!(
        main.read(base, (STOCK_ROWS * ROW) as usize),
        stock.read(table, (STOCK_ROWS * ROW) as usize)
    );
    let region = port.region("cf.expansion").unwrap();
    assert!(
        u64::from(base) >= region.start
            && u64::from(base) + u64::from((STOCK_ROWS + RUN_TIME_ROWS) * ROW) <= region.end
    );
    let params = reg(&p, "params");
    assert_eq!(params["first"], STOCK_ROWS);
    assert_eq!(params["count"], RUN_TIME_ROWS);
    // a run-time row starts as a copy of its template (stock code 0xd5): the owner word is the template's
    let template = main.u32s(base + 0xd5 * ROW, 1)[0];
    for k in [0, 7, RUN_TIME_ROWS - 1] {
        assert_eq!(
            main.u32s(base + (STOCK_ROWS + k) * ROW, 1)[0],
            template,
            "row {k}"
        );
    }

    // every reference into the first row points into the copy at the same offset; the nine that fix a later row do not
    let refs = stock_refs(&stock, table);
    assert_eq!(refs.len(), 59 + FIXED_REFS.len());
    for &r in &refs {
        let before = stock.u32s(r, 1)[0];
        let after = main.u32s(r, 1)[0];
        if FIXED_REFS.contains(&r) {
            assert_eq!(after, before, "{r:#x} stays on the flash table");
        } else {
            assert!(before - table < ROW, "{r:#x}");
            assert_eq!(after, base + (before - table), "{r:#x}");
        }
    }
    // every clamp bound grows by the reserved rows, except the two compares of the value-class readers (their hooks displace them and map the code first) and the loops over the stock rows
    let bounds = stock_bounds(&stock, STOCK_ROWS);
    let hooked = [
        at("cf.param.fn.value_class") + 4,
        at("cf.param.fn.value_class_b") + 4,
    ];
    let mut raised = 0;
    for &b in &bounds {
        let before = stock.u32s(b + 2, 1)[0];
        let after = main.u32s(b + 2, 1)[0];
        if hooked.contains(&b) {
            assert_eq!(main.read(b, 2), [0x4e, 0xf9], "{b:#x}: the hook's jmp");
        } else {
            assert_eq!(after, before + RUN_TIME_ROWS, "{b:#x}");
            raised += 1;
        }
    }
    assert_eq!(raised, 59);
    // the loops over the stock rows end on `bne` and keep the stock count
    for loop_end in [0x40014708, 0x40024352, 0x400a61a0] {
        assert_eq!(main.u32s(loop_end + 2, 1)[0], STOCK_ROWS, "{loop_end:#x}");
    }
}

#[test]
fn the_hooks_sit_at_their_sites_and_answer_a_run_time_machine_on_the_core() {
    let Some(Patched { applied, stock }) = patched() else {
        return;
    };
    let registry = registry();
    let raw = image(STOCK).unwrap();
    let port = registry
        .find(&Firmware::parse(&raw).unwrap().syx_sha256)
        .unwrap();
    let at = |name: &str| port.anchor(name).unwrap().addr as u32;
    let p = plan(&applied);
    let main = Main::new(&applied.syx, stock.data.len());
    let layout = applied
        .plan
        .info
        .iter()
        .find(|e| e.name == "rows_info")
        .unwrap();
    let info = main.u32s(layout.addr as u32, w::WORDS);
    let expansion = port.region("cf.expansion").unwrap();

    // each site holds a `jmp` into the expansion region
    for site in [
        at("cf.machine.site.gain_index"),
        at("cf.machine.site.track_type_store"),
        at("cf.param.fn.value_class_b") + 4,
    ] {
        assert_eq!(main.read(site, 2), [0x4e, 0xf9], "{site:#x}");
        let target = u64::from(main.u32s(site + 2, 1)[0]);
        assert!(
            target >= expansion.start && target < expansion.end,
            "{site:#x}"
        );
    }

    let mut mem = Memory {
        image: &main,
        overlay: BTreeMap::new(),
    };
    let mut before = Memory {
        image: &stock,
        overlay: BTreeMap::new(),
    };

    // the machine descriptor reader answers a run-time type from its registry row (type-dispatch-dt2.s), so it needs no hook of its own here
    let reader = at("cf.machine.fn.dispatch");
    let row = reg(&p, "machines")["addr"].as_u64().unwrap() as u32;
    assert_eq!(
        mem.call(reader, FIRST_TYPE, 0),
        row + 64 * (FIRST_TYPE - STOCK_TYPES)
    );
    assert_eq!(mem.call(reader, 5, 0), before.call(reader, 5, 0));

    // the gain reader, stopped after its `lea gain_table,A0`: the index in d0 is a stock id's own and entry 0 for an id past the table
    let gain = at("cf.machine.site.gain_index") - 4;
    let table = |id: u32| {
        let mut mem = Memory {
            image: &main,
            overlay: BTreeMap::new(),
        };
        let cpu = mem.run(gain, gain + 4 + 6, &[id, 0x1234], &[], &[]);
        (cpu.d[0], cpu.a[0])
    };
    for id in [0, 8, 18, 44] {
        assert_eq!(table(id).0, id, "id {id}");
    }
    for id in [45, 46, FIRST_TYPE, FIRST_TYPE + TYPES - 1, 0x1000] {
        assert_eq!(table(id).0, 0, "id {id}");
    }
    assert_eq!(table(8).1, table(45).1, "the table is the same one");

    // the track type store: the digital tracks take any type, the tracks 8 .. 11 no run-time type
    let store = at("cf.machine.site.track_type_store");
    const ARRAY: u32 = 0x8000_2f50;
    const RECORD_BYTE: u32 = 0x4700_4000;
    for (track, byte, stored) in [
        (3, 70u8, true),
        (7, 64, true),
        (8, 70, false),
        (11, 64, false),
        (9, 5, true),
        (9, 0xff, true),
        (8, 63, true),
    ] {
        mem.overlay.insert(ARRAY + track, 0x11);
        mem.overlay.insert(RECORD_BYTE, byte);
        let cpu = mem.run(
            store,
            store + 6,
            &[],
            &[(0, ARRAY), (1, RECORD_BYTE)],
            &[(2, track)],
        );
        let got = mem.read8(ARRAY + track).unwrap();
        assert_eq!(
            got,
            if stored { byte } else { 0x11 },
            "track {track} byte {byte:#x}"
        );
        assert_eq!(cpu.d[0], track, "the displaced move.l d2,d0 still runs");
    }

    // the second value-class reader maps a run-time code to its template before the stock clamp (d1 after the compare; scs sets d0 for a code below the count)
    let reader = at("cf.param.fn.value_class_b");
    let first = reg(&p, "params")["first"].as_u64().unwrap() as u32;
    let template = 0xd5;
    for code in [first, first + RUN_TIME_ROWS - 1] {
        let cpu = mem.run(reader, reader + 0xc, &[code], &[], &[]);
        assert_eq!(cpu.d[1], template, "code {code}");
        assert_eq!(cpu.d[0] & 0xff, 0xff, "code {code}");
    }
    for code in [0x10, STOCK_ROWS - 1, first + RUN_TIME_ROWS, 5000] {
        let cpu = mem.run(reader, reader + 0xc, &[code], &[], &[]);
        let stock_cpu = before.run(reader, reader + 0xc, &[code], &[], &[]);
        assert_eq!(
            (cpu.d[1], cpu.d[0] & 0xff),
            (stock_cpu.d[1], stock_cpu.d[0] & 0xff),
            "code {code}"
        );
    }
    let _ = END;
}

#[test]
fn the_stock_reverse_maps_answer_a_run_time_type_from_the_relocated_ram_tables_and_rows_info_names_them()
 {
    let Some(Patched { applied, stock }) = patched() else {
        return;
    };
    let registry = registry();
    let raw = image(STOCK).unwrap();
    let port = registry
        .find(&Firmware::parse(&raw).unwrap().syx_sha256)
        .unwrap();
    let at = |name: &str| port.anchor(name).unwrap().addr as u32;
    let p = plan(&applied);
    let main = Main::new(&applied.syx, stock.data.len());
    let layout = applied
        .plan
        .info
        .iter()
        .find(|e| e.name == "rows_info")
        .unwrap();
    let info = main.u32s(layout.addr as u32, w::WORDS);
    let symbol = |name: &str| {
        p["symbols"]
            .as_object()
            .unwrap()
            .iter()
            .find(|(k, _)| k.starts_with("core/rows@") && k.ends_with(&format!(":{name}")))
            .and_then(|(_, v)| v.as_u64())
            .unwrap() as u32
    };
    assert_eq!(
        [
            info[w::NAME_STRIDE],
            info[w::PERMIT_STRIDE],
            info[w::PAGEMAP_STRIDE]
        ],
        [8, 4, 132]
    );
    assert_eq!(info[w::RAM_A], symbol("mf_ram_a"));
    assert_eq!(info[w::RAM_B], symbol("mf_ram_b"));
    assert_eq!(info[w::RAM_C], symbol("mf_ram_c"));
    assert_eq!(info[w::RAM_LONGS], 10);
    assert_eq!(
        [info[w::RAM_KEY_A], info[w::RAM_KEY_B], info[w::RAM_KEY_C]],
        [0x11, 0x10, 0x80]
    );
    assert_eq!(
        info[w::P_TABLE],
        section(&p, "pf_table")["addr"].as_u64().unwrap() as u32
    );

    // the readers of the three tables, run on the patched image: a code the service writes at (type, key) comes back for type 64 .. 71 and for no stock type
    let mut mem = Memory {
        image: &main,
        overlay: BTreeMap::new(),
    };
    let entry_a = at("cf.machine.site.bound_last.5") - 0x36;
    let entry_b = at("cf.machine.site.bound_last.6") - 0x3c;
    let entry_c = at("cf.machine.site.bound_last.7") - 0x2a;
    for ty in [FIRST_TYPE, FIRST_TYPE + TYPES - 1] {
        for slot in [0u32, 9] {
            let code = 0x300 + ty * 16 + slot;
            let put = |mem: &mut Memory, table: u32, value: u32| {
                mem.write32(table + 4 * (ty * 10 + slot), value).unwrap()
            };
            put(&mut mem, info[w::RAM_A], code);
            put(&mut mem, info[w::RAM_B], code + 1);
            put(&mut mem, info[w::RAM_C], code + 2);
            assert_eq!(
                mem.call_regs(entry_a, &[info[w::RAM_KEY_A] + slot, ty], &[], &[])
                    .d[0],
                code,
                "A type {ty} slot {slot}"
            );
            assert_eq!(
                mem.call_regs(entry_b, &[0, ty, info[w::RAM_KEY_B] + slot], &[], &[])
                    .d[0],
                code + 1,
                "B type {ty} slot {slot}"
            );
            assert_eq!(
                mem.call_regs(entry_c, &[0, ty, info[w::RAM_KEY_C] + slot], &[], &[])
                    .d[0],
                code + 2,
                "C type {ty} slot {slot}"
            );
        }
    }
}

#[test]
fn a_reservation_of_more_parameter_rows_than_the_registry_takes_is_refused() {
    let Some(raw) = image(STOCK) else { return };
    let Some(mut lib) = library(vec![]) else {
        return;
    };
    lib.lower(&patchkit::typed::Models::from_dir(&root().join("devices")).unwrap())
        .unwrap();
    let rows = lib
        .modules
        .iter_mut()
        .find(|m| m.id() == "core/rows")
        .unwrap();
    let params = rows
        .manifest
        .registry
        .iter_mut()
        .find(|r| r.name == "params" && r.devices == ["dn2", "st"])
        .unwrap();
    params.max = RUN_TIME_ROWS - 1;
    let Err(e) = apply_rows(&raw, &lib) else {
        panic!("more rows than the registry takes were accepted")
    };
    let e = e.to_string();
    assert!(e.contains("params"), "{e}");
}

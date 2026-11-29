//! `core/rows` on the peer-CPU device's real image: the machine tables the firmware indexes by type, relocated with rows for the run-time types 64 .. 71 and the gap types between.
//! What the patch writes is read back from the patched MAIN OS: the table copies, the raised type bounds, the repointed operands, the list builder's sizes and `rows_info`.
// device-literals: allow
use super::*;
use dkrt_svc_rows::rows_info::w;

const STOCK: &str = "Syntakt_OS1.42.syx";
/// The stock machine types of the firmware's tables, the first run-time type and the run-time types.
const STOCK_TYPES: u32 = 45;
const DYN_FIRST: u32 = 64;
const DYN_TYPES: u32 = 8;
const TOTAL: u32 = DYN_FIRST + DYN_TYPES;

fn prepared() -> Option<(Vec<u8>, Library)> {
    let raw = image(STOCK)?;
    let mut lib = library(vec![])?;
    lib.lower(&patchkit::typed::Models::from_dir(&root().join("devices")).unwrap())
        .unwrap();
    Some((raw, lib))
}

fn stock_device_id(stock: &Firmware) -> u32 {
    patchkit::devdata::by_syx_id(stock.device_id).unwrap().digikit_id.unwrap()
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

#[test]
fn the_machine_tables_have_a_row_for_every_type_and_the_firmware_reads_them_there() {
    let Some((raw, lib)) = prepared() else { return };
    let stock = Firmware::parse(&raw).unwrap();
    let registry = registry();
    let port = registry.find(&stock.syx_sha256).unwrap();
    let at = |name: &str| port.anchor(name).unwrap().addr as u32;
    let applied = apply_rows(&raw, &lib).unwrap();
    let p = plan(&applied);
    let native = stock.section(3).unwrap();
    let before = Main {
        data: native.data.clone(),
        base: native.dest,
        segs: vec![],
    };
    let main = Main::new(&applied.syx, native.data.len());
    let sec = |name: &str| section(&p, name)["addr"].as_u64().unwrap() as u32;
    let u32_at = |m: &Main, a: u32| m.u32s(a, 1)[0];
    let u8_at = |m: &Main, a: u32| m.read(a, 1)[0];

    // the registry spans the stock count to the last run-time type; the gap rows between are the registry's gaps
    let machines = reg(&p, "machines");
    assert_eq!(machines["first"], STOCK_TYPES);
    assert_eq!(machines["count"], TOTAL - STOCK_TYPES);
    assert_eq!(
        machines["entries"].as_array().unwrap().len() as u32,
        DYN_TYPES
    );
    assert_eq!(
        machines["gaps"].as_array().unwrap().len() as u32,
        DYN_FIRST - STOCK_TYPES
    );

    // every table: the stock rows unchanged, one row for each added type
    for (name, anchor, stride) in [
        ("mf_names", "cf.machine.data.name.table", 8),
        ("mf_permit", "cf.machine.data.permit.table", 4),
        ("mf_pertype", "cf.machine.data.pertype.table", 1),
        ("mf_pagemap", "cf.machine.data.pagemap.table", 132),
    ] {
        let s = section(&p, name);
        assert_eq!(s["bytes"], TOTAL * stride, "{name}");
        assert_eq!(s["copied"], STOCK_TYPES * stride, "{name}");
        let n = (STOCK_TYPES * stride) as usize;
        assert_eq!(
            main.read(sec(name), n),
            before.read(at(anchor), n),
            "{name}: the stock rows"
        );
    }
    let row = |name: &str, stride: u32, t: u32| main.read(sec(name) + t * stride, stride as usize);
    // a gap type and a run-time type read alike: permit 0, no name, the page map of the template row (all 0x13)
    for t in [STOCK_TYPES, 50, DYN_FIRST, TOTAL - 1] {
        assert_eq!(row("mf_permit", 4, t), [0; 4], "type {t}");
        for word in [0, 4] {
            let name = u32_at(&main, sec("mf_names") + t * 8 + word);
            assert_eq!(u8_at(&main, name), 0, "type {t}: the name is empty");
        }
        assert_eq!(
            row("mf_pagemap", 132, t),
            before.read(at("cf.machine.data.pagemap.table") + 34 * 132, 132),
            "type {t}"
        );
        assert_eq!(
            u8_at(&main, sec("mf_pertype") + t),
            u8_at(&before, at("cf.machine.data.pertype.table")),
            "type {t}: the byte of type 0"
        );
    }

    // the type bounds: the last stock type (44), the stock count (45) and the count + 1 become the last row, the row count and the row count + 1
    let imm = |site: &str, off: u32| u8_at(&main, at(site) + off);
    for i in 0..9 {
        assert_eq!(
            imm(&format!("cf.machine.site.bound_last.{i}"), 1),
            (TOTAL - 1) as u8,
            "bound_last.{i}"
        );
    }
    for i in 0..3 {
        assert_eq!(
            imm(&format!("cf.machine.site.bound_count.{i}"), 1),
            TOTAL as u8,
            "bound_count.{i}"
        );
    }
    assert_eq!(imm("cf.machine.site.bound_over.0", 1), (TOTAL + 1) as u8);
    assert_eq!(imm("cf.machine.site.bound_pagemap", 3), TOTAL as u8);
    // the pseudo type of track 12 is read by the same function and stays 45: its `moveq` is not a bound of the rows
    assert_eq!(
        imm("cf.machine.site.bound_pagemap", 0x16 + 1),
        STOCK_TYPES as u8
    );

    // the list builder's buffer: one long for each type
    let alloc = TOTAL * 4;
    assert_eq!(
        main.read(at("cf.machine.site.list_alloc.0"), 2),
        (alloc as u16).to_be_bytes()
    );
    assert_eq!(u32_at(&main, at("cf.machine.site.list_alloc.1")), alloc);

    // an operand into a table keeps its offset into the copy (the permit readers address it at +2 too)
    for (site, copy, anchor, n) in [
        ("ref_names", "mf_names", "cf.machine.data.name.table", 2),
        ("ref_permit", "mf_permit", "cf.machine.data.permit.table", 3),
        (
            "ref_pertype",
            "mf_pertype",
            "cf.machine.data.pertype.table",
            1,
        ),
        (
            "ref_pagemap",
            "mf_pagemap",
            "cf.machine.data.pagemap.table",
            2,
        ),
    ] {
        for i in 0..n {
            let a = at(&format!("cf.machine.site.{site}.{i}"));
            assert_eq!(
                u32_at(&main, a),
                sec(copy) + (u32_at(&before, a) - at(anchor)),
                "{site}.{i}"
            );
        }
    }
    // the three boot-built RAM tables are blocks of the expansion bss, one for each table, large enough for every type
    let mut blocks = vec![];
    for (tag, n) in [("a", 3), ("b", 2), ("c", 2)] {
        let sites: Vec<u32> = (0..n)
            .map(|i| u32_at(&main, at(&format!("cf.machine.site.ref_ram_{tag}.{i}"))))
            .collect();
        assert!(
            sites.iter().all(|&v| v == sites[0]),
            "ram {tag}: {sites:x?}"
        );
        assert_eq!(
            u64::from(sites[0]),
            p["symbols"]
                .as_object()
                .unwrap()
                .iter()
                .find(|(k, _)| k.starts_with("core/rows@") && k.ends_with(&format!(":mf_ram_{tag}")))
                .and_then(|(_, v)| v.as_u64())
                .unwrap()
        );
        assert_ne!(
            sites[0],
            u32_at(&before, at(&format!("cf.machine.site.ref_ram_{tag}.0")))
        );
        blocks.push(sites[0]);
    }
    blocks.sort();
    let ram = TOTAL * 10 * 4;
    assert!(blocks.windows(2).all(|b| b[1] - b[0] >= ram), "{blocks:x?}");
    assert_eq!(
        main.read(at("cf.machine.site.ram_clear_size"), 2),
        (ram as u16).to_be_bytes()
    );

    // rows_info: the registry, the tables and the capacity of the image agree with the rows above
    let layout = applied
        .plan
        .info
        .iter()
        .find(|e| e.name == "rows_info")
        .unwrap();
    let info = main.u32s(layout.addr as u32, w::WORDS);
    // what the machines service reads of this table to accept it (`info::usable`, `check::fits`): the device's id, the registry, and reserved rows within the
    // registry state's arrays (a table that reserves more is refused with E_NO_REGISTRY at the module's first load)
    assert_eq!(info[w::DEVICE], stock_device_id(&stock), "device id");
    assert_ne!(info[w::M_ROWS], 0, "machines.rows");
    assert!(info[w::M_DYN_N] as usize <= dkrt_sdk::limits::MACHINE_ROWS);
    assert!(
        info[w::P_DYN_N] as usize <= dkrt_sdk::limits::PARAM_ROWS,
        "{} reserved parameter rows, the registry holds {}",
        info[w::P_DYN_N],
        dkrt_sdk::limits::PARAM_ROWS
    );
    assert!(info[w::PG_DYN_N] as usize <= dkrt_sdk::limits::PAGE_ROWS);
    assert_eq!(info[w::M_FIRST], STOCK_TYPES);
    assert_eq!(info[w::M_COUNT], TOTAL - STOCK_TYPES);
    assert_eq!(info[w::M_DYN0], DYN_FIRST);
    assert_eq!(info[w::M_DYN_N], DYN_TYPES);
    assert_eq!(info[w::CAPS], DYN_TYPES, "cap_machine_rows");
    assert_eq!(info[w::NAMES], sec("mf_names"));
    assert_eq!(info[w::PERMIT], sec("mf_permit"));
    assert_eq!(info[w::PERTYPE], sec("mf_pertype"));
    assert_eq!(info[w::PAGEMAP], sec("mf_pagemap"));
    assert_eq!(
        info[w::LIST_STOCK],
        0,
        "the stock display order has no copy here"
    );
}

#[test]
fn a_stock_table_that_is_not_the_stock_bytes_is_refused_by_section_name() {
    let Some((raw, mut lib)) = prepared() else {
        return;
    };
    let rows = lib
        .modules
        .iter_mut()
        .find(|m| m.id() == "core/rows")
        .unwrap();
    let permit = rows
        .manifest
        .section
        .iter_mut()
        .find(|s| s.name == "mf_permit" && s.devices == ["st"])
        .unwrap();
    permit.from.expect_sha256 = Some("0".repeat(64));
    let Err(e) = apply_rows(&raw, &lib) else {
        panic!("a wrong stock table was accepted")
    };
    let e = e.to_string();
    assert!(e.contains("mf_permit"), "{e}");
}

//! `core/rows` (runtime/platform/rows): the parameter table reservation, host checks without firmware.
//!
//! - the reserved rows are one count from the device file (`[limits]`), and no other module reserves parameter rows;
//! - the row expressions and the write ops of the manifest against an independent row builder (finding 02);
//! - the `pf_t2` routine of the committed object on the ColdFire core (an added code answers with its template's code);
//! - `rows_info` (version, blocks, recipe, cap words) of the committed object against the device file.

use coldfire::{Bus, BusError, Cpu};
use patchkit::devdata;
use patchkit::dko::Dko;
use patchkit::expr::{self, Env};
use patchkit::link;
use patchkit::module::{Library, Module};
use std::collections::BTreeMap;
use std::path::PathBuf;

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn rows_module(lib: &Library) -> &Module {
    lib.get("core/rows").expect("core/rows is in the library")
}

fn limit(dev: &str, name: &str) -> u64 {
    devdata::by_short(dev)
        .and_then(|d| {
            d.limit_of(&format!("rows_limit_{name}"))
                .or_else(|| d.limit_of(name))
        })
        .unwrap_or_else(|| panic!("{dev} has no [limits] {name}"))
}

/// The devices core/rows has an object for.
fn devices(m: &Module) -> Vec<String> {
    let mut v: Vec<String> = m
        .manifest
        .object
        .iter()
        .flat_map(|o| o.devices.clone())
        .collect();
    v.sort();
    v.dedup();
    v
}

fn stock_edit_devices(m: &Module) -> &[String] {
    &m.manifest
        .registry
        .iter()
        .find(|reg| reg.name == "param_edits")
        .unwrap()
        .devices
}

/// Rows of block `id` (`dp0`, `dp1`, ...) that `m` reserves on `dev`.
fn reserved(m: &Module, dev: &str, prefix: &str) -> u64 {
    m.manifest
        .entry
        .iter()
        .filter(|e| {
            e.registry == "params"
                && e.id.starts_with(prefix)
                && e.id[prefix.len()..].bytes().all(|b| b.is_ascii_digit())
                && e.devices.iter().any(|d| d == dev)
        })
        .count() as u64
}

#[test]
fn the_reserved_rows_are_the_limits_of_the_device_file() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let rows = rows_module(&lib);
    for dev in devices(rows) {
        // the run-time machines' parameters, 7 knobs and the level of a page for each effect slot, the cells of the send page
        assert_eq!(
            reserved(rows, &dev, "dp"),
            limit(&dev, "param_rows"),
            "{dev}"
        );
        assert_eq!(
            reserved(rows, &dev, "fp"),
            8 * limit(&dev, "fx_slots"),
            "{dev}"
        );
        assert_eq!(
            reserved(rows, &dev, "fs"),
            limit(&dev, "send_rows"),
            "{dev}"
        );
        assert!(
            limit(&dev, "send_rows") >= limit(&dev, "send_slots"),
            "{dev}"
        );
    }
    // no other module reserves parameter rows: the claim policy of a block is its user's, the rows are the platform's
    for m in &lib.modules {
        if m.id() == "core/rows" || m.manifest.module.category != "core" {
            continue;
        }
        assert!(
            m.manifest.entry.iter().all(|e| e.registry != "params"),
            "{} adds parameter rows; core/rows reserves them",
            m.id()
        );
    }
}

// ---- the row expressions -------------------------------------------------------------------------------------------

const TABLE: i64 = 0x4020_0000;

/// Stock parameter table of `count` rows with distinctive words.
fn stock_table(count: usize, words: usize) -> Vec<u8> {
    let mut out = vec![];
    for r in 0..count as u32 {
        for w in 0..words as u32 {
            let v = r
                .wrapping_mul(0x0101_0101)
                .wrapping_add(w.wrapping_mul(0x0007_0001));
            out.extend_from_slice(&v.to_be_bytes());
        }
    }
    out
}

/// Names and bytes an expression of the manifest reads; `this` is one anchor address.
struct Ctx<'a> {
    anchors: BTreeMap<&'a str, i64>,
    symbols: BTreeMap<&'a str, i64>,
    mem: Vec<(i64, Vec<u8>)>,
    fields: BTreeMap<&'a str, i64>,
}

impl Env for Ctx<'_> {
    fn symbol(&self, name: &str) -> Option<i64> {
        self.symbols.get(name).copied()
    }
    fn field(&self, name: &str) -> Option<i64> {
        self.fields.get(name).copied()
    }
    fn image(&self, anchor: &str, off: i64, width: u8) -> patchkit::Result<i64> {
        let at = self.anchors[anchor] + off;
        for (base, bytes) in &self.mem {
            if at >= *base && at + width as i64 <= *base + bytes.len() as i64 {
                let s = (at - base) as usize;
                let mut v = 0i64;
                for b in &bytes[s..s + width as usize] {
                    v = v << 8 | *b as i64;
                }
                return Ok(v);
            }
        }
        panic!("read of {width} bytes at {at:#x}: outside the stock bytes");
    }
}

fn word(table: &[u8], row: usize, row_bytes: usize, off: usize) -> i64 {
    let at = row * row_bytes + off;
    u32::from_be_bytes(table[at..at + 4].try_into().unwrap()) as i64
}

/// The appended row of a parameter, word by word, written out independently of the manifest (finding 02: one device's
/// rows are mirrored over the eight descriptor slots, the other's carry the sound-array slot itself).
fn expected_row(
    sound_array_slot: bool,
    table: &[u8],
    row_bytes: usize,
    t: usize,
    slot: i64,
    min: i64,
    max: i64,
    default: i64,
    name: i64,
    short: i64,
) -> Vec<i64> {
    let w = |off| word(table, t, row_bytes, off);
    if sound_array_slot {
        let mut row = vec![
            w(0),
            slot,
            min,
            max,
            default,
            w(0x14),
            w(0x18),
            w(0x1c),
            w(0x20),
            w(0x24),
            name,
            w(0x2c),
            short,
        ];
        if row_bytes == 60 {
            row.extend([w(0x34), w(0x38)]);
        }
        return row;
    }
    let mirror = 25 + slot + (slot >> 2) * 2;
    let cc = if slot == 3 { 0xffff } else { 0x10 + slot };
    vec![
        w(0),
        mirror,
        min,
        max,
        default,
        w(0x14),
        cc << 16 | (w(0x18) & 0xffff),
        0x80 + slot,
        w(0x20),
        w(0x24),
        name,
        w(0x2c),
        short,
        w(0x34),
        w(0x38),
    ]
}

#[test]
fn the_row_expressions_match_an_independent_row_builder() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let rows = rows_module(&lib);
    let sections: Vec<_> = rows
        .manifest
        .section
        .iter()
        .filter(|s| s.name == "pf_table")
        .collect();
    assert!(!sections.is_empty());
    for sec in sections {
        let dev = sec.devices.first().expect("pf_table names its device");
        let append = sec.append.as_ref().expect("pf_table appends rows");
        let row_bytes = if sec.from.len.is_some() { 60 } else { 52 };
        assert_eq!(append.row.len() * 4, row_bytes, "{dev}");
        let table = stock_table(0x113, row_bytes / 4);
        // a section either mirrors the slots or takes the sound-array slot itself (25 ..= 64)
        let sound_array_slot = append.row[1].text() == "$slot";
        // or the knob position through the device's frame groups ([modules.frame]: finding 164), the rest of the row as for a sound-array slot
        let framed = append.row[1].text().starts_with("18 + $slot");
        for template in [0usize, 0xd1, 0x112] {
            for slot in 0..8i64 {
                let ctx = Ctx {
                    anchors: [("cf.param.data.descriptor_table", TABLE)].into(),
                    symbols: BTreeMap::new(),
                    mem: vec![(TABLE, table.clone())],
                    fields: [
                        ("template", template as i64),
                        ("slot", slot),
                        ("min", 0),
                        ("max", 0x7f00),
                        ("default", 0x4000),
                        ("name", 0x47f0_0010),
                        ("short", 0x47f0_0020),
                    ]
                    .into(),
                };
                let got: Vec<i64> = append
                    .row
                    .iter()
                    .map(|e| expr::eval_str(&e.text(), &ctx).unwrap() & 0xffff_ffff)
                    .collect();
                let want = expected_row(
                    sound_array_slot || framed,
                    &table,
                    row_bytes,
                    template,
                    if framed { 18 + slot + slot / 6 } else { slot },
                    0,
                    0x7f00,
                    0x4000,
                    0x47f0_0010,
                    0x47f0_0020,
                );
                assert_eq!(got, want, "{dev} template {template:#x} slot {slot}");
            }
        }
        // the copied length is the stock count, read from the accessor's compare immediate
        let Some(len) = sec.from.len.as_ref().map(|len| len.text()) else {
            continue; // this port hashes the complete source table in its data anchor
        };
        let ctx = Ctx {
            anchors: [("cf.param.fn.value_class", 0x2000)].into(),
            symbols: BTreeMap::new(),
            mem: vec![(0x2006, 0x113u32.to_be_bytes().to_vec())],
            fields: BTreeMap::new(),
        };
        assert_eq!(expr::eval_str(&len, &ctx).unwrap(), 0x113 * 60, "{dev}");
    }
}

#[test]
fn the_reference_and_bound_writes_move_every_reader_into_the_copy() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let rows = rows_module(&lib);
    for dev in stock_edit_devices(rows) {
        let write = |anchors: &str| {
            let ops: Vec<_> = rows
                .manifest
                .op
                .iter()
                .filter(|o| o.anchors.as_deref() == Some(anchors) && o.devices.contains(dev))
                .collect();
            assert_eq!(ops.len(), 1, "{dev} {anchors}");
            ops[0]
        };
        // a reference into the stock table is repointed at the same offset of the copy
        let refs = write("cf.param.sites.descriptor_table.ref.*");
        assert_eq!((refs.offset, refs.width), (0, Some(4)), "{dev}");
        let old = TABLE as u32 + 120;
        let ctx = Ctx {
            anchors: [("this", 0x1000), ("cf.param.data.descriptor_table", TABLE)].into(),
            symbols: [
                ("pf_table", 0x47f0_0000),
                ("cf.param.data.descriptor_table", TABLE),
            ]
            .into(),
            mem: vec![(0x1000, old.to_be_bytes().to_vec())],
            fields: BTreeMap::new(),
        };
        let v = expr::eval_str(&refs.value.as_ref().unwrap().text(), &ctx).unwrap();
        assert_eq!(v, 0x47f0_0000 + 120, "{dev}");
        // a clamp bound `cmpi.l #N,Dn` (the immediate at +2) grows by the number of added rows
        let bounds = write("cf.param.sites.descriptor_table.bound.*");
        assert_eq!((bounds.offset, bounds.width), (2, Some(4)), "{dev}");
        let ctx = Ctx {
            anchors: [("this", 0x2000)].into(),
            symbols: [("params.count", 3)].into(),
            mem: vec![(0x2002, 0x113u32.to_be_bytes().to_vec())],
            fields: BTreeMap::new(),
        };
        let v = expr::eval_str(&bounds.value.as_ref().unwrap().text(), &ctx).unwrap();
        assert_eq!(v, 0x113 + 3, "{dev}");
    }
}

// ---- the object on the ColdFire core -------------------------------------------------------------------------------

struct Ram(Vec<u8>);

impl Bus for Ram {
    fn read8(&mut self, addr: u32) -> Result<u8, BusError> {
        self.0
            .get(addr as usize)
            .copied()
            .ok_or(BusError { addr, write: false })
    }
    fn read16(&mut self, addr: u32) -> Result<u16, BusError> {
        Ok(u16::from_be_bytes([
            self.read8(addr)?,
            self.read8(addr + 1)?,
        ]))
    }
    fn read32(&mut self, addr: u32) -> Result<u32, BusError> {
        Ok(u32::from_be_bytes([
            self.read8(addr)?,
            self.read8(addr + 1)?,
            self.read8(addr + 2)?,
            self.read8(addr + 3)?,
        ]))
    }
    fn write8(&mut self, addr: u32, value: u8) -> Result<(), BusError> {
        *self
            .0
            .get_mut(addr as usize)
            .ok_or(BusError { addr, write: true })? = value;
        Ok(())
    }
    fn write16(&mut self, addr: u32, value: u16) -> Result<(), BusError> {
        for (i, b) in value.to_be_bytes().iter().enumerate() {
            self.write8(addr + i as u32, *b)?;
        }
        Ok(())
    }
    fn write32(&mut self, addr: u32, value: u32) -> Result<(), BusError> {
        for (i, b) in value.to_be_bytes().iter().enumerate() {
            self.write8(addr + i as u32, *b)?;
        }
        Ok(())
    }
}

const FIRST: u32 = 0x113;
const ROWS: u32 = 0x8000;
const EDITS: u32 = 0x9000;
const TAIL: u32 = 0xa000;
const ROW_SIZE: u32 = 28;
const BASE: u64 = 0x1000;
// where the test puts the machine registry: types `M_FIRST ..` in rows of `M_ROW_SIZE` bytes, the last `DYN_N` of them reserved from `M_DYN0`
const M_ROWS: u64 = 0x4000;
const M_ROW_SIZE: u64 = 64;
const M_FIRST: u64 = 7;
const M_COUNT: u64 = 17;
const M_DYN0: u64 = 16;
const PG_ROW_SIZE: u64 = 84;

/// Registry row layouts of the manifest: the byte offset of a field.
fn field_offset(m: &Module, registry: &str, field: &str) -> u32 {
    let r = m
        .manifest
        .registry
        .iter()
        .find(|r| r.name == registry)
        .unwrap();
    4 * r.field.iter().position(|f| f.name == field).unwrap() as u32
}

/// The object of `dev` named `stem`, linked at `BASE` with `externs` by the name the object uses.
fn linked(m: &Module, dev: &str, stem: &str, externs: &BTreeMap<String, u64>) -> link::Linked {
    let (o, dko): (_, &Dko) = m
        .manifest
        .object
        .iter()
        .zip(&m.objects)
        .find(|(o, _)| o.path.contains(stem) && o.devices.iter().any(|d| d == dev))
        .unwrap_or_else(|| panic!("no {stem} object for {dev}"));
    // the object's own names for its externs: the manifest maps each to a symbol of the image
    let _ = o;
    link::link(dko, BASE, externs).unwrap()
}

/// What `pf_t2` makes of `code`, with `stock_edits` rows of (code, class) behind `ROWS` templates.
fn run_pf_t2(
    m: &Module,
    dev: &str,
    templates: &[u32],
    edits: &[(u32, u32)],
    code: u32,
) -> (u32, u32, u32, u32) {
    let externs: BTreeMap<String, u64> = [
        ("_pf_first", FIRST as u64),
        ("_pf_count", templates.len() as u64),
        ("_pf_rows", ROWS as u64),
        ("_pf_rowsize", ROW_SIZE as u64),
        ("_pe_count", edits.len() as u64),
        ("_pe_rows", EDITS as u64),
        ("_pe_rowsize", ROW_SIZE as u64),
        ("_pf_t_t2", TAIL as u64),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let l = linked(m, dev, "params", &externs);
    let mut ram = Ram(vec![0; 0x10000]);
    ram.0[BASE as usize..BASE as usize + l.image.len()].copy_from_slice(&l.image);
    let template_at = field_offset(m, "params", "template");
    for (i, t) in templates.iter().enumerate() {
        ram.write32(ROWS + i as u32 * ROW_SIZE + template_at, *t)
            .unwrap();
    }
    let (code_at, class_at) = (
        field_offset(m, "param_edits", "code"),
        field_offset(m, "param_edits", "class"),
    );
    for (i, (c, k)) in edits.iter().enumerate() {
        ram.write32(EDITS + i as u32 * ROW_SIZE + code_at, *c)
            .unwrap();
        ram.write32(EDITS + i as u32 * ROW_SIZE + class_at, *k)
            .unwrap();
    }
    let mut cpu = Cpu::new();
    cpu.pc = l.symbols["pf_t2"] as u32;
    cpu.sr = 0x2700;
    cpu.a[7] = 0xf000;
    cpu.d[0] = code;
    cpu.d[1] = 5;
    cpu.a[0] = 9;
    for _ in 0..200 {
        if cpu.pc == TAIL {
            break;
        }
        cpu.step(&mut ram).unwrap();
        assert_eq!(cpu.last_exception, None);
    }
    assert_eq!(cpu.pc, TAIL, "pf_t2 of {dev} must leave through its tail");
    (cpu.d[0], cpu.d[1], cpu.a[0], cpu.a[7])
}

#[test]
fn an_added_code_answers_with_its_template_and_other_codes_are_kept() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let m = rows_module(&lib);
    let templates = [0xd1, 0x20, 0x112];
    for dev in stock_edit_devices(m) {
        for code in [0, 0x112, FIRST + 3, 0x1000] {
            // below the first added code and past the last: unchanged, and nothing else of the caller changes
            assert_eq!(
                run_pf_t2(m, dev, &templates, &[], code),
                (code, 5, 9, 0xf000),
                "{dev} {code:#x}"
            );
        }
        for (k, t) in templates.iter().enumerate() {
            assert_eq!(
                run_pf_t2(m, dev, &templates, &[], FIRST + k as u32),
                (*t, 5, 9, 0xf000),
                "{dev} added {k}"
            );
        }
    }
}

#[test]
fn an_edited_stock_code_answers_with_its_class() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let m = rows_module(&lib);
    let templates = [0xd1, 0x20, 0x112];
    let edits = [(0x103, 0xd1), (0x20, 0)];
    for dev in stock_edit_devices(m) {
        // an edit with a class: the code's knob cell is drawn as that class; an edit without one, a code with no edit and an added code are as before
        let r = |code| run_pf_t2(m, dev, &templates, &edits, code).0;
        assert_eq!(r(0x103), 0xd1, "{dev}");
        assert_eq!(r(0x20), 0x20, "{dev}");
        assert_eq!(r(0x102), 0x102, "{dev}");
        assert_eq!(r(FIRST), 0xd1, "{dev}");
        assert_eq!(r(FIRST + 2), 0x112, "{dev}");
    }
}

#[test]
fn value_class_hook_only_remaps_codes_inside_its_reservation() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let m = rows_module(&lib);
    let dev = m
        .manifest
        .object
        .iter()
        .find(|o| o.externs.contains_key("_pf_tail"))
        .and_then(|o| o.devices.first())
        .unwrap();
    let first = 505u32;
    let externs = [
        ("_pf_first", first as u64),
        ("_pf_count", 2),
        ("_pf_rows", ROWS as u64),
        ("_pf_rowsize", ROW_SIZE as u64),
        ("_pf_tail", TAIL as u64),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let l = linked(m, dev, "params", &externs);
    let mut ram = Ram(vec![0; 0x10000]);
    ram.0[BASE as usize..BASE as usize + l.image.len()].copy_from_slice(&l.image);
    let template = field_offset(m, "params", "template");
    ram.write32(ROWS + template, 213).unwrap();
    ram.write32(ROWS + ROW_SIZE + template, 12).unwrap();
    for (code, expected) in [
        (0, 0),
        (504, 504),
        (505, 213),
        (506, 12),
        (507, 507),
        (u32::MAX, u32::MAX),
    ] {
        let mut cpu = Cpu::new();
        cpu.pc = l.symbols["pf_value_class"] as u32;
        cpu.sr = 0x2700;
        cpu.d[0] = 0x1234;
        cpu.d[1] = code;
        cpu.a[0] = 0x5678;
        cpu.a[7] = 0xf000;
        for _ in 0..20 {
            if cpu.pc == TAIL {
                break;
            }
            cpu.step(&mut ram).unwrap();
            assert_eq!(cpu.last_exception, None);
        }
        assert_eq!(cpu.pc, TAIL, "code {code}");
        assert_eq!(
            (cpu.d[0], cpu.d[1], cpu.a[0], cpu.a[7]),
            (0x1234, expected, 0x5678, 0xf000)
        );
    }
}

#[test]
fn the_row_layout_of_the_manifest_is_the_one_the_assembly_reads() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let m = rows_module(&lib);
    // the routine's source: the one `params.s` under src/cf (both devices link it)
    let src = std::fs::read_dir(m.dir.join("src/cf"))
        .unwrap()
        .map(|d| d.unwrap().path().join("params.s"))
        .find(|p| p.exists())
        .map(|p| std::fs::read_to_string(p).unwrap())
        .expect("params.s");
    let equ = |name: &str| -> u32 {
        let line = src
            .lines()
            .find(|l| l.trim_start().starts_with(&format!(".equ {name},")))
            .unwrap_or_else(|| panic!("no .equ {name}"));
        let v = line
            .split(',')
            .nth(1)
            .unwrap()
            .split('|')
            .next()
            .unwrap()
            .trim();
        v.parse().unwrap()
    };
    assert_eq!(field_offset(m, "params", "template"), equ("P_TEMPLATE"));
    assert_eq!(field_offset(m, "param_edits", "class"), equ("E_CLASS"));
    for r in ["params", "param_edits"] {
        let reg = m.manifest.registry.iter().find(|x| x.name == r).unwrap();
        assert!(
            reg.field
                .iter()
                .all(|f| f.kind == "u32" || f.kind == "cstr"),
            "{r}"
        );
        assert_eq!(
            4 * reg.field.len() as u32,
            ROW_SIZE,
            "{r}: the tests' row size"
        );
    }
}

// ---- rows_info -----------------------------------------------------------------------------------------------------

/// Word numbers of `rows_info` (runtime/platform/rows/src/cf/rows-info.inc has the layout).
const W_MAGIC: usize = 0;
const W_VERSION: usize = 1;
const W_DEVICE: usize = 2;
const W_M_ROWS: usize = 3;
const W_M_ROW_SIZE: usize = 4;
const W_M_FIRST: usize = 5;
const W_M_COUNT: usize = 6;
const W_M_DYN0: usize = 7;
const W_M_DYN_N: usize = 8;
const W_NAMES: usize = 9;
const W_PERMIT: usize = 10;
const W_PERTYPE: usize = 11;
const W_OFFSETS: usize = 12;
const W_TABLE: usize = 20;
const W_SPEC_ROWS: usize = 21;
const W_SPEC_ROW: usize = 22;
const W_FIRST: usize = 23;
const W_COUNT: usize = 24;
const W_DP0: usize = 25;
const W_DP_ROWS: usize = 26;
const W_TABLE_ROW: usize = 27;
const W_SPEC_TEMPLATE: usize = 28;
const W_EMPTY: usize = 29;
const W_RECIPE: usize = 30;
const RECIPE_WORDS: usize = 15;
const W_KNOBS: usize = 45;
const W_SLOT_BASE: usize = 46;
const W_RESERVE_TEMPLATE: usize = 47;
const W_PG_ROWS: usize = 50;
const W_PG_ROW_SIZE: usize = 51;
const W_PG_FIRST: usize = 52;
const W_PG_DYN0: usize = 53;
const W_PG_DYN_N: usize = 54;
const W_PGO: usize = 55;
const W_PG_FREE: usize = 60;
const W_M_ENTRIES: usize = 87;
const W_SLOTMAP: usize = 88;
const W_READER_REAL: usize = 89;
const W_LIST_STOCK: usize = 90;
const W_PG_COUNT: usize = 91;
const W_BLOCKS: usize = 92;
const W_BLOCK0: usize = 93;
const BLOCK_WORDS: usize = 4;
const W_TOTAL: usize = 105;

#[test]
fn rows_info_states_the_reservation_of_the_device_file() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let m = rows_module(&lib);
    for dev in devices(m) {
        let info = devdata::by_short(&dev).unwrap();
        let (dp, fp, fs) = (
            limit(&dev, "param_rows"),
            8 * limit(&dev, "fx_slots"),
            limit(&dev, "send_rows"),
        );
        // the symbols the object takes from the image: the addresses are the layout the packer would give
        let (stock, count) = (FIRST as u64, (dp + fp + fs) + 3);
        let externs: BTreeMap<String, u64> = m
            .manifest
            .object
            .iter()
            .filter(|o| o.path.contains("rows-info") && o.devices.iter().any(|d| *d == dev))
            .flat_map(|o| o.externs.iter())
            .map(|(name, target)| {
                let v = match target.as_str() {
                    "params.first" => stock,
                    "params.count" => count,
                    "params.dp0.index" => stock,
                    "params.fp0.index" => stock + dp,
                    "params.fs0.index" => stock + dp + fp,
                    "params.rows" => 0x5000,
                    "params.row_size" => ROW_SIZE as u64,
                    "pf_table" => 0x6000,
                    "machines.rows" => M_ROWS,
                    "machines.row_size" => M_ROW_SIZE,
                    "machines.first" => M_FIRST,
                    "machines.count" => M_COUNT,
                    "machines.entries" => M_COUNT,
                    t if t.starts_with("machines.dyn") && t.ends_with(".index") => M_DYN0,
                    "mf_names" => 0x7000,
                    "mf_permit" => 0x7100,
                    "mf_pertype" => 0x7200,
                    "mf_list_stock" => 0x7300,
                    "mf_reader_real" => 0x7400,
                    "pages.rows" => 0x7500,
                    "pages.row_size" => PG_ROW_SIZE,
                    "pages.first" => 0,
                    "pages.dpg0.index" => 0,
                    "pages.count" => 8,
                    t => panic!("{dev}: rows_info takes {t}, which this test does not place"),
                };
                (name.clone(), v)
            })
            .collect();
        // the two symbols the object takes by their own names (the dispatch object defines them)
        let mut externs = externs;
        externs.insert("mf_empty".into(), 0x7600);
        externs.insert("mf_slotmap".into(), 0x7700);
        let l = linked(m, &dev, "rows-info", &externs);
        let at = l.symbols["rows_info"] as usize - BASE as usize;
        let w = |i: usize| {
            u32::from_be_bytes(l.image[at + 4 * i..at + 4 * i + 4].try_into().unwrap()) as u64
        };
        assert_eq!(w(W_MAGIC), 0x524f_5753, "{dev} 'ROWS'");
        assert_eq!(w(W_VERSION), 2, "{dev}");
        assert_eq!(w(W_DEVICE), info.digikit_id.unwrap() as u64, "{dev}");
        let section = m
            .manifest
            .section
            .iter()
            .find(|s| s.name == "pf_table" && s.devices.contains(&dev))
            .unwrap();
        let row_bytes = 4 * section.append.as_ref().unwrap().row.len() as u64;
        assert_eq!((w(W_TABLE), w(W_TABLE_ROW)), (0x6000, row_bytes), "{dev}");
        assert_eq!(
            (w(W_SPEC_ROWS), w(W_SPEC_ROW), w(W_SPEC_TEMPLATE)),
            (
                0x5000,
                ROW_SIZE as u64,
                field_offset(m, "params", "template") as u64
            ),
            "{dev}"
        );
        assert_eq!((w(W_FIRST), w(W_COUNT)), (stock, count), "{dev}");
        // three blocks, one for each user, contiguous from the first code, each with the template of a free row
        assert_eq!(w(W_BLOCKS), 3, "{dev}");
        let mut next = stock;
        for (b, (user, n)) in [(1, dp), (2, fp), (3, fs)].into_iter().enumerate() {
            let o = W_BLOCK0 + b * BLOCK_WORDS;
            assert_eq!(
                (w(o), w(o + 1), w(o + 2)),
                (
                    user,
                    if n == 0 && !stock_edit_devices(m).contains(&dev) {
                        0
                    } else {
                        next
                    },
                    n
                ),
                "{dev} block {b}"
            );
            assert!(
                w(o + 3) < stock,
                "{dev} block {b}: the template of a free row is a stock code"
            );
            next += n;
        }
        assert_eq!(w(W_TOTAL), dp + fp + fs, "{dev} reserved rows");
        assert_eq!(
            w(W_TOTAL),
            reserved(m, &dev, "dp") + reserved(m, &dev, "fp") + reserved(m, &dev, "fs"),
            "{dev}: the manifest reserves what rows_info states"
        );
        // the machine registry: where the rows are, the reserved types and the offsets of a row's fields (the field order of the registry, which the services and the assembly name)
        let off = |f: &str| field_offset(m, "machines", f) as u64;
        assert_eq!(
            (
                w(W_M_ROWS),
                w(W_M_ROW_SIZE),
                w(W_M_FIRST),
                w(W_M_COUNT),
                w(W_M_DYN0)
            ),
            (M_ROWS, M_ROW_SIZE, M_FIRST, M_COUNT, M_DYN0),
            "{dev}"
        );
        assert_eq!(
            m.manifest
                .registry
                .iter()
                .find(|r| r.name == "machines")
                .unwrap()
                .field
                .len() as u64
                * 4,
            M_ROW_SIZE,
            "{dev}: the row size of the machines registry"
        );
        assert_eq!(w(W_M_DYN_N), limit(&dev, "machine_rows"), "{dev}");
        assert_eq!(
            (W_OFFSETS..W_OFFSETS + 8).map(w).collect::<Vec<_>>(),
            [
                "d_long", "d_short", "f0", "clone_of", "position", "own_dsp", "name", "short"
            ]
            .map(off),
            "{dev}"
        );
        let legacy = stock_edit_devices(m).contains(&dev);
        assert_eq!(
            (w(W_NAMES), w(W_PERMIT), w(W_LIST_STOCK)),
            if legacy {
                (0x7000, 0x7100, 0x7300)
            } else {
                (0, 0, 0)
            },
            "{dev}"
        );
        assert_eq!(w(W_EMPTY), 0x7600, "{dev} an empty string of the image");
        // parameters: the first block is the machines service's
        assert_eq!((w(W_DP0), w(W_DP_ROWS)), (stock, dp), "{dev}");
        assert_eq!(w(W_RESERVE_TEMPLATE), w(W_BLOCK0 + 3), "{dev}");
        // the pages of a device that has them, and none on a device without
        let pages = limit(&dev, "page_rows");
        let page_words: Vec<u64> = (W_PG_ROWS..=W_PG_FREE).map(w).collect();
        if pages == 0 {
            assert!(page_words.iter().all(|x| *x == 0), "{dev}: no page rows");
            assert_eq!(
                (w(W_PG_COUNT), w(W_SLOTMAP) != 0),
                (0, legacy),
                "{dev}: a table of a device without pages"
            );
        } else {
            let pg = |f: &str| field_offset(m, "pages", f) as u64;
            assert_eq!(
                (
                    w(W_PG_ROWS),
                    w(W_PG_ROW_SIZE),
                    w(W_PG_FIRST),
                    w(W_PG_DYN0),
                    w(W_PG_DYN_N)
                ),
                (0x7500, PG_ROW_SIZE, 0, 0, pages),
                "{dev}"
            );
            assert_eq!(
                m.manifest
                    .registry
                    .iter()
                    .find(|r| r.name == "pages")
                    .unwrap()
                    .field
                    .len() as u64
                    * 4,
                PG_ROW_SIZE,
                "{dev}: the row size of the pages registry"
            );
            assert_eq!(
                (W_PGO..W_PGO + 5).map(w).collect::<Vec<_>>(),
                [pg("name"), pg("title"), pg("c0"), pg("machine"), pg("s0")],
                "{dev}"
            );
            assert_eq!(
                (w(W_PG_FREE), w(W_PG_COUNT), w(W_READER_REAL)),
                (0x7fff_ffff, 8, 0x7400),
                "{dev}"
            );
        }
        // the knobs of a machine come from the device file's [modules.knobs]
        let file = std::fs::read_dir(root().join("devices"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().is_some_and(|x| x == "toml"))
            .filter_map(|p| {
                toml::from_str::<toml::Value>(&std::fs::read_to_string(p).unwrap()).ok()
            })
            .find(|t| {
                t.get("digikit").and_then(|d| d["id"].as_integer())
                    == info.digikit_id.map(i64::from)
            })
            .expect("the device file");
        if let Some(kn) = file.get("modules").and_then(|m| m.get("knobs")) {
            assert_eq!(
                (w(W_KNOBS), w(W_SLOT_BASE)),
                (
                    kn["count"].as_integer().unwrap() as u64,
                    kn["slot_base"].as_integer().unwrap() as u64
                ),
                "{dev}"
            );
        }
        // the cap words the admission reads before a service loads
        for (name, key) in [
            ("cap_machine_rows", "machine_rows"),
            ("cap_param_rows", "param_rows"),
            ("cap_page_rows", "page_rows"),
            ("cap_send_slots", "send_slots"),
        ] {
            let d = m
                .manifest
                .info
                .iter()
                .find(|i| i.name == name)
                .unwrap_or_else(|| panic!("{dev}: no {name}"));
            if !d.devices.contains(&dev) {
                assert_eq!(limit(&dev, key), 0, "{dev} missing {name}");
                continue;
            }
            let off: usize = d
                .symbol
                .as_deref()
                .unwrap()
                .strip_prefix("rows_info + ")
                .unwrap()
                .parse()
                .unwrap();
            assert_eq!(w(off / 4), limit(&dev, key), "{dev} {name}");
        }
        // the recipe of a row: each word of the appended row is a copy of a word of the template (0 ..= 0x3c) or a value of the entry (0x100 ...)
        let sec = m
            .manifest
            .section
            .iter()
            .find(|s| s.name == "pf_table" && s.devices.iter().any(|d| *d == dev))
            .unwrap();
        let row = &sec.append.as_ref().unwrap().row;
        let template_expr =
            format!("image.u32(cf.param.data.descriptor_table + {row_bytes} * $template + ");
        for (i, e) in row.iter().enumerate() {
            let t = e.text();
            let want = if let Some(rest) = t.strip_prefix(&template_expr) {
                u64::from_str_radix(rest.trim_end_matches(')').trim_start_matches("0x"), 16)
                    .unwrap()
            } else {
                match t.as_str() {
                    "$min" => 0x100,
                    "$max" => 0x101,
                    "$default" => 0x102,
                    "$name" => 0x103,
                    "$short" => 0x104,
                    // the computed words: the mirror index (over the eight slots, or the sound-array slot), the kind word and 0x80 + slot
                    "$slot" => 0x108,
                    s if s.starts_with("25 + $slot") => 0x105,
                    s if s.starts_with("18 + $slot") => 0x109,
                    s if s.starts_with("(0x10 + $slot") => 0x106,
                    "0x80 + $slot" => 0x107,
                    other => panic!("{dev} word {i}: the recipe has no code for {other}"),
                }
            };
            assert_eq!(w(W_RECIPE + i), want, "{dev} recipe word {i} ({t})");
        }
        assert!((row.len()..RECIPE_WORDS).all(|i| w(W_RECIPE + i) == 0));
    }
}

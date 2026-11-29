//! The module contract (`sdk/sdk.toml`): the major version numbers and the log kinds of the digikit runtime, and the numbers of the
//! SysEx protocol. `patchkit gen` writes the Rust constants of the runtime and the Python table of `tools/device/dklog.py` from it,
//! the protocol numbers for the Python and Rust hosts, and `gen --check` keeps them current.

use crate::error::*;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fmt::Write;

/// The contract file, relative to the repository root.
pub const SOURCE: &str = "sdk/sdk.toml";
/// The generated Rust file, relative to the repository root.
pub const RUST_OUT: &str = "runtime/core/sdk/src/gen_sdk.rs";
/// The generated Python file, relative to the repository root.
pub const PY_OUT: &str = "tools/device/dklog_kinds.py";
/// The generated SHARC+ include of the machine contract, relative to the repository root.
pub const INC_OUT: &str = "sdk/dsp/contract/dk_machine.inc";
/// The generated SHARC+ include of the FX contract, relative to the repository root.
pub const FX_INC_OUT: &str = "sdk/dsp/contract/dk_fx.inc";
/// The generated C header of the machine contract's numbers, relative to the repository root.
pub const C_MACHINE_OUT: &str = "sdk/include/dk/gen/machine_consts.h";
/// The generated C header of the FX contract's numbers, relative to the repository root.
pub const C_FX_OUT: &str = "sdk/include/dk/gen/fx_consts.h";
/// The generated C header of the machine contract's structs and entry points, relative to the repository root.
pub const C_MACHINE_VIEW_OUT: &str = "sdk/include/dk/gen/machine.h";
/// The generated C header of the FX contract's structs and entry point, relative to the repository root.
pub const C_FX_VIEW_OUT: &str = "sdk/include/dk/gen/fx.h";
/// The generated C header of the service imports (`[[import]]` with `service`), relative to the repository root.
pub const C_IMPORTS_OUT: &str = "sdk/include/dk/gen/imports.h";
/// The constants of `[page] consts`: the public header.
pub const C_PAGE_CONSTS_OUT: &str = "sdk/include/dk/gen/page_consts.h";
/// The generated C header of the format limits, relative to the repository root.
pub const C_LIMITS_OUT: &str = "sdk/include/dk/gen/limits.h";
/// The generated C header of the status codes (`DK_E_*`), relative to the repository root.
pub const C_STATUS_OUT: &str = "sdk/include/dk/core/status.h";
/// The generated C header of the record kinds, relative to the repository root.
pub const C_RECORDS_OUT: &str = "sdk/include/dk/gen/records.h";
/// The runtime log kinds (`[[log.kind]]`) as C `#define`s, for code that logs through `dk_log_event`.
pub const C_LOG_KINDS_OUT: &str = "sdk/include/dk/gen/log_kinds.h";
/// The logical key names of the device files (`[input.keys]`), written by `devgen::keys_h`.
pub const C_KEYS_OUT: &str = "sdk/include/dk/gen/keys.h";
/// The generated C header of the sample pool numbers, relative to the repository root.
pub const C_SAMPLE_OUT: &str = "sdk/include/dk/gen/sample.h";
/// The generated SHARC+ include of the sample pool record layout, relative to the repository root.
pub const SAMPLE_INC_OUT: &str = "sdk/dsp/contract/dk_sample_pool.inc";
/// The generated slot offsets of the hook stubs (`[dsp.slots]`).
pub const STUB_INC_OUT: &str = "sdk/dsp/contract/dk_stub.inc";
/// The generated register classes of the DSP contract for the rules check of `dksharc`, relative to the repository root.
pub const RULES_RS_OUT: &str = "packages/dksharc/src/rules_table.rs";
/// The generated document of the DSP register contract, relative to the repository root.
pub const REGISTERS_MD_OUT: &str = "sdk/dsp/REGISTERS.md";
/// The generated Rust format limits of the `.dkm` loader (re-exported by `dkneeds`), relative to the repository root.
pub const LIMITS_RS_OUT: &str = "packages/dkneeds/src/gen_limits.rs";
/// The generated room of the runtime's row table, relative to the repository root.
pub const SERVICES_RS_OUT: &str = "runtime/core/src/rs/src/package/gen_services.rs";
/// The generated hash of the `dkrt-abi` boundary files (`SVC_ABI`, docs/plans/runtime-and-services.md section 13.2), relative to the repository root.
pub const SVC_ABI_OUT: &str = "runtime/core/abi/src/gen_svc_abi.rs";
/// The generated Python protocol numbers, relative to the repository root.
pub const PROTO_PY_OUT: &str = "tools/device/dkproto.py";
/// The generated Rust protocol numbers of the host client, relative to the repository root.
pub const PROTO_RS_OUT: &str = "packages/dkupload/src/gen_proto.rs";
/// The generated TypeScript protocol numbers (the web and desktop client), relative to the repository root.
pub const PROTO_TS_OUT: &str = "packages/dk-session/src/gen_proto.ts";
/// The generated Rust numbers of the bulk link (`[protocol.bulk]`), relative to the repository root.
pub const BULK_RS_OUT: &str = "packages/dkbulk/src/gen_bulk.rs";
/// The generated TypeScript numbers of the bulk link.
pub const BULK_TS_OUT: &str = "packages/dk-session/src/gen_bulk.ts";

const HEADER: &str = "Generated by `patchkit gen` from sdk/sdk.toml. Do not edit.";
const LEVELS: [&str; 5] = ["error", "warn", "info", "debug", "trace"];
const PY_WIDTH: usize = 88;
/// Prettier's `printWidth` (the generated TypeScript must stay unchanged by `prettier --write`).
const TS_WIDTH: usize = 120;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sdk {
    runtime: Runtime,
    keys: KeysToml,
    machine: Machine,
    fx: Fx,
    log: Log,
    spans: Spans,
    protocol: Protocol,
    limits: LimitsSection,
    format: FormatLayout,
    capacity: Capacity,
    records: Records,
    service: Vec<ServiceDecl>,
    settings: Settings,
    load: Load,
    sample: SampleToml,
    handle: Handle,
    import: Vec<Import>,
    page: PageToml,
    dsp: DspToml,
}
/// `[dsp]` of `sdk/sdk.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DspToml {
    registers: DspRegisters,
    slots: DspSlots,
}
/// `[dsp.slots]`: the slot block of core/dsp-link that the hook stubs of the image read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DspSlots {
    /// Words of the block (`DK_SLOTS`).
    words: u32,
    /// The slots in index order (`DK_SLOT_<NAME>` is the byte offset 4 * index).
    names: Vec<String>,
}
/// `[dsp.registers]`: the register contract of module DSP code. Entries are names (`B3`), ranges (`R0-R15`) or groups (`MR`, `ASTAT`, `STKY`, `LCNTR`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DspRegisters {
    clobber: Vec<String>,
    keep: Vec<String>,
    stack: Vec<String>,
    never_write: Vec<String>,
    entry: DspEntry,
}
/// The registers of the entry convention: the entry address (free to use: both adapters restore it) and the return address (keep).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DspEntry {
    entry: String,
    #[serde(rename = "return")]
    ret: String,
}
impl DspRegisters {
    /// (class, rule, entries) in table order.
    fn classes(&self) -> [(&'static str, &'static str, &Vec<String>); 4] {
        [
            ("clobber", "free to use", &self.clobber),
            (
                "keep",
                "save before the first write, restore before every return",
                &self.keep,
            ),
            (
                "stack",
                "the stack pointer: changes only by balanced pushes and pops (post-modify with M6 or M7, or MODIFY by a constant), holds its entry value at every return, is never loaded with another address",
                &self.stack,
            ),
            (
                "never_write",
                "no write at all: the stock interrupt code reads these at any instruction",
                &self.never_write,
            ),
        ]
    }
}
/// Group names of `[dsp.registers]`: the registers `dksharc::defuse::reg_name` prints for one name of the manual.
const REG_GROUPS: [(&str, &[&str]); 4] = [
    ("MR", &["MRF", "MRB", "MSF", "MSB"]),
    ("ASTAT", &["ASTATX", "ASTATY"]),
    ("STKY", &["STKYX", "STKYY"]),
    ("LCNTR", &["LCNTR", "CURLCNTR", "LADDR"]),
];
/// The page constants: `[page]` of `sdk/sdk.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PageToml {
    /// `DK_PAGE_KNOBS`: the encoders on a page.
    knobs: usize,
    /// Glyphs, display kinds and routes that builders use: written to the public header.
    consts: Vec<MachineConst>,
}
/// A name a module may import: `[[import]]`, in the order of the runtime's table.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Import {
    name: String,
    /// Required unless `kind` is `helper`.
    sig: Option<String>,
    doc: String,
    /// The module whose presence the import needs (it is 0 without it).
    requires: Option<String>,
    /// `helper`: a compiler helper or a call declared in another header (no prototype in <dk/gen/imports.h>).
    kind: Option<String>,
    /// With `requires`: the runtime hands out a stub when that module is absent. The stub returns this value (`"0"`, `"-1"`), the status
    /// `DK_E_MISSING` (`"missing"`, for an `i32` result) or nothing (`"void"`).
    absent: Option<String>,
    /// The service the import belongs to (`[handle] services`). `service`, `since` and `context` are set together; only a compiler helper has none.
    service: Option<String>,
    /// The runtime version that added the import, "major.minor.patch" (at most `[runtime] version`).
    since: Option<String>,
    /// Where the import may be called (`[handle] contexts`).
    context: Option<String>,
    /// A test-only import (of a test-only service): not in the runtime's table, the public headers or the docs.
    #[serde(default)]
    test: bool,
    /// The import is a function of a service file (an export of a `.dks`, listed in its header from the provided imports of its service): the runtime's table has no entry for it, and a module resolves it at load from the provider's
    /// exports (`dk_param_get` of `machines.dks`).
    #[serde(default)]
    provided: bool,
    /// With `provided`: the module of the service's `dks/src` that holds the hand-written function (`fw`, `builder`, `glue`). Without it the export is a pure
    /// wrapper that `patchkit gen` writes to `gen_exports.rs`: `build::<name without dk_ and module_ctx_>(&ImportCore, args...)`.
    #[serde(default)]
    wrapper: Option<String>,
    /// With `provided`: an export that only the runtime calls by name (`handlers::exports`): it is in the file's export list and `gen_exports.rs`, and in no header, no
    /// document and no import table of a module.
    #[serde(default)]
    internal: bool,
}
/// The opaque handle types, services and call contexts of the service imports: `[handle]` of `sdk/sdk.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Handle {
    /// C names (`dk_module_ctx`): `typedef struct <name> <name>;` in the generated imports header; a `u8` pointer in Rust.
    types: Vec<String>,
    services: Vec<String>,
    contexts: Vec<String>,
    /// The callback types of the service imports, by name (`io_step_fn`): the C type is `dk_<name>`, the Rust type `<Name>`. The names end in `_fn`.
    callbacks: BTreeMap<String, String>,
}
/// The typed C view of a contract: `[machine.c]`, `[fx.c]`. Entries are `"<type> <name> // doc"`; `fns` are `"<ret> <name>(<args>) // doc"`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CView {
    /// The input struct's fields; the names equal the contract's name list in order.
    #[serde(alias = "voice_in", alias = "fx_in")]
    pub input: Vec<String>,
    /// The descriptor struct's fields; the names equal the contract's name list in order.
    pub desc: Vec<String>,
    pub fns: Vec<String>,
    /// A block comment after the banner of the header.
    #[serde(default)]
    pub intro: Option<String>,
    /// A block comment before the entry points: register rules and calling convention.
    #[serde(default)]
    pub rules: Option<String>,
    /// A block comment above the descriptor struct (replaces the short default).
    #[serde(default)]
    pub desc_doc: Option<String>,
}
/// The SysEx protocol's numbers: `[protocol]` of `sdk/sdk.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Protocol {
    version: u8,
    commands: BTreeMap<String, u8>,
    /// The commands of run-time service modules, by name (`REMOTE_KEY`): each lies in a range of `ranges`. A module registers them with `dk_host_register`.
    #[serde(default)]
    service: BTreeMap<String, u8>,
    status: BTreeMap<String, Status>,
    caps: BTreeMap<String, u32>,
    /// Command numbers a run-time module may register (`dk_host_register`): name -> [first, last]. Request numbers are 6 bits (bit 6 of the
    /// command byte marks a reply), so a range lies in 0x01..=0x3f and overlaps no command and no other range.
    #[serde(default)]
    ranges: BTreeMap<String, [u8; 2]>,
    limits: ProtoLimits,
    bulk: Bulk,
}
/// `[protocol.bulk]`: the framing and commands of the USB bulk link (docs/plans/usb-fast.md section 5).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bulk {
    magic: String,
    reply_flag: u8,
    header: u32,
    data_max: u32,
    align: u32,
    vid: u16,
    class: u8,
    packet: u32,
    nonce_len: u32,
    frame_slack: u32,
    flags: BTreeMap<String, u16>,
    commands: BTreeMap<String, u8>,
}
/// `[protocol.limits]`: the sizes of the upload protocol, generated into every language.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProtoLimits {
    max_chunk: u32,
    read_max: u32,
    peek_max: u32,
    max_request_wire: u32,
    max_reply_wire: u32,
    query_request_max: u32,
    query_reply_max: u32,
}
impl ProtoLimits {
    /// (generated name, value) in file order.
    fn all(&self) -> [(&'static str, u32); 7] {
        [
            ("MAX_CHUNK", self.max_chunk),
            ("READ_MAX", self.read_max),
            ("PEEK_MAX", self.peek_max),
            ("MAX_REQUEST_WIRE", self.max_request_wire),
            ("MAX_REPLY_WIRE", self.max_reply_wire),
            ("QUERY_REQUEST_MAX", self.query_request_max),
            ("QUERY_REPLY_MAX", self.query_reply_max),
        ]
    }
}
/// `[capacity]`: the kinds of a CAPACITY entry.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Capacity {
    kinds: BTreeMap<String, CapKind>,
}
/// One kind of `[capacity.kinds]`: its number, and for a resource a fit looks at (`fit = true`) what it is called to a person.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CapKind {
    id: u8,
    #[serde(default)]
    fit: bool,
    label: Option<String>,
    /// The key of `[limits.max]` that is the most the consumers of this kind can hold (their array sizes): the reported limit never exceeds it.
    ceiling: Option<String>,
}
/// `[records]`: the record kinds of the `register` section and the resources of a module's `uses` (R7).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Records {
    kinds: BTreeMap<String, RecKind>,
    resources: BTreeMap<String, Resource>,
}
/// One service: `[[service]]`, provided by a `.dks` provider (a module with `role = "service"`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ServiceDecl {
    name: String,
    /// A test-only service: not in public SDK headers, docs or templates.
    #[serde(default)]
    test: bool,
}
/// One record kind: its number, the whole record's length (header included) and the service that owns it.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RecKind {
    id: u32,
    len: u32,
    service: String,
    /// A module emits the record with `dk_record_add`.
    #[serde(default)]
    generic: bool,
}
/// One resource of a module's `uses`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resource {
    id: u32,
    capacity: Option<String>,
}
/// The kind numbers by name.
fn kind_ids(sdk: &Sdk) -> BTreeMap<String, u8> {
    sdk.capacity
        .kinds
        .iter()
        .map(|(n, k)| (n.clone(), k.id))
        .collect()
}
/// `[settings]`: the settings record's area and its keys (docs/design/digikit-store.md, "The settings record").
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// Copies of the record (the runtime writes the one that is not current): 2.
    pub copies: u32,
    /// Sectors of one copy.
    pub sectors: u32,
    pub key_max: u32,
    pub value_max: u32,
    /// The keys by owner: a key that starts with `prefix` is decoded as `value` by the host readers.
    pub key: Vec<SettingsKey>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsKey {
    pub prefix: String,
    pub value: String,
}

/// `[settings]` of the `sdk/sdk.toml` this crate was built with (the device files' `settings_sectors` must equal `copies * sectors`).
pub fn settings() -> Settings {
    parse(include_str!("../../../sdk/sdk.toml"))
        .expect("sdk/sdk.toml parses")
        .settings
}

/// `[limits]` of `sdk/sdk.toml`: only the contract maxima, `[limits.max]`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LimitsSection {
    max: LimitsMax,
    format: FormatLimits,
}
/// `[format]`: the layout of the `.dkm` header and of its DSP section, as named `u32` constants.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FormatLayout {
    consts: Vec<MachineConst>,
}
/// `[limits.format]`: the format limits of the `.dkm` loader that every host tool and the runtime share (`dkneeds`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FormatLimits {
    dkm_header: u32,
    dsp_header: u32,
    max_records: u32,
    max_relocs: u32,
    max_imports: u32,
    max_cf_imports: u32,
    max_state_voices: u32,
    max_state_bytes: u32,
    granule: u32,
    dsp_slack: u32,
    arena_hdr: u32,
    collect_bytes: u32,
    table_magic: u32,
    table_version: u32,
    provider_max: u32,
    install_sites: u32,
    install_patches: u32,
    service_patches_max: u32,
    slots_max: u32,
    info_max: u32,
}
/// The value of a `[format] consts` entry (the header offsets), 0 if it is missing.
fn header_const(sdk: &Sdk, name: &str) -> u32 {
    sdk.format
        .consts
        .iter()
        .find(|c| c.name == name)
        .map_or(0, |c| c.value)
}
/// The format limits in file order, then the ones that come from other keys: (generated name, value).
/// `MAX_VOICES` and `MAX_FX` are the contract maxima `machine_rows` and `fx_slots`.
fn format_limits(sdk: &Sdk) -> Vec<(&'static str, u32)> {
    let f = &sdk.limits.format;
    vec![
        ("DKM_HEADER", f.dkm_header),
        ("DSP_HEADER", f.dsp_header),
        ("MAX_RECORDS", f.max_records),
        ("MAX_RELOCS", f.max_relocs),
        ("MAX_IMPORTS", f.max_imports),
        ("MAX_CF_IMPORTS", f.max_cf_imports),
        ("MAX_STATE_VOICES", f.max_state_voices),
        ("MAX_STATE_BYTES", f.max_state_bytes),
        ("GRANULE", f.granule),
        ("DSP_SLACK", f.dsp_slack),
        ("ARENA_HDR", f.arena_hdr),
        ("COLLECT_BYTES", f.collect_bytes),
        ("TABLE_MAGIC", f.table_magic),
        ("TABLE_VERSION", f.table_version),
        ("PROVIDER_MAX", f.provider_max),
        ("INSTALL_SITES", f.install_sites),
        ("INSTALL_PATCHES", f.install_patches),
        ("SERVICE_PATCHES_MAX", f.service_patches_max),
        ("SLOTS_MAX", f.slots_max),
        ("INFO_MAX", f.info_max),
        ("DSP_SLOT_WORDS", sdk.dsp.slots.words),
        ("MAX_VOICES", sdk.limits.max.machine_rows as u32),
        ("MAX_FX", sdk.limits.max.fx_slots as u32),
        ("MAX_SELECTION", sdk.limits.max.modules as u32),
        ("MAX_MACHINE_TYPES", sdk.limits.max.machine_types as u32),
        ("MAX_MACHINE_PAGES", sdk.limits.max.machine_pages as u32),
        (
            "MAX_SHORTCUT_BINDINGS",
            sdk.limits.max.shortcut_bindings as u32,
        ),
    ]
}

/// The record kinds and resources (`[records]`), one `KIND_`, `LEN_` and `RES_` constant each and the tables `KINDS` (kind, length,
/// owning service) and `RESOURCES` (id, name), with `indent`. The runtime (`gen_sdk.rs`) and dkneeds (`gen_limits.rs`) carry the same text.
fn records_consts(sdk: &Sdk, indent: &str) -> String {
    let mut s = String::new();
    let mut kinds: Vec<_> = sdk.records.kinds.iter().collect();
    kinds.sort_by_key(|(_, k)| k.id);
    for (n, k) in &kinds {
        let _ = writeln!(s, "{indent}pub const KIND_{n}: u32 = {};", k.id);
        let _ = writeln!(s, "{indent}pub const LEN_{n}: u32 = {:#x};", k.len);
    }
    let _ = writeln!(
        s,
        "{indent}/// Every record kind in the order of its number: (kind, record length with its header, owning service)."
    );
    let _ = writeln!(
        s,
        "{indent}pub const KINDS: [(u32, u32, &str); {}] = [",
        kinds.len()
    );
    for (n, k) in &kinds {
        let _ = writeln!(s, "{indent}    (KIND_{n}, LEN_{n}, {:?}),", k.service);
    }
    let _ = writeln!(s, "{indent}];");
    // a table for each service file that owns a kind (the `service!` glue of a `.dks` declares them)
    for d in sdk.service.iter() {
        let own: Vec<_> = kinds.iter().filter(|(_, k)| k.service == d.name).collect();
        if own.is_empty() {
            continue;
        }
        let _ = writeln!(
            s,
            "{indent}/// The kinds of the `{}` service: (kind, record length).",
            d.name
        );
        let _ = writeln!(
            s,
            "{indent}pub const KINDS_{}: [(u32, u32); {}] = [",
            d.name.to_uppercase(),
            own.len()
        );
        for (n, _) in &own {
            let _ = writeln!(s, "{indent}    (KIND_{n}, LEN_{n}),");
        }
        let _ = writeln!(s, "{indent}];");
    }
    // a service of `[handle] services` that a `.dks` provides (no `rust` row) is not the runtime's: the planner must load its provider, so it is not in this list
    let runtime_services = runtime_service_names(sdk);
    let _ = writeln!(
        s,
        "{indent}/// The services of `[handle] services` that are in the runtime image (not the ones a `.dks` provides): the names a module's `NEEDS` meets without a provider (hashed by `dkneeds::keys::name_hash`)."
    );
    let _ = writeln!(
        s,
        "{indent}pub const HANDLE_SERVICES: [&str; {}] = [",
        runtime_services.len()
    );
    for n in &runtime_services {
        let _ = writeln!(s, "{indent}    {n:?},");
    }
    let _ = writeln!(s, "{indent}];");
    let _ = writeln!(
        s,
        "{indent}/// The kind names of `[records.kinds]` in lower case with their numbers: the `kind` of a `[[record]]` of a module.toml."
    );
    let _ = writeln!(
        s,
        "{indent}pub const KIND_NAMES: [(&str, u32); {}] = [",
        kinds.len()
    );
    for (n, _) in &kinds {
        let _ = writeln!(s, "{indent}    ({:?}, KIND_{n}),", n.to_lowercase());
    }
    let _ = writeln!(s, "{indent}];");
    let generic: Vec<_> = kinds.iter().filter(|(_, k)| k.generic).collect();
    let _ = writeln!(
        s,
        "{indent}/// The kinds a module emits with `dk_record_add`."
    );
    let _ = writeln!(
        s,
        "{indent}pub const GENERIC_KINDS: [u32; {}] = [",
        generic.len()
    );
    for (n, _) in &generic {
        let _ = writeln!(s, "{indent}    KIND_{n},");
    }
    let _ = writeln!(s, "{indent}];");
    let mut res: Vec<_> = sdk.records.resources.iter().collect();
    res.sort_by_key(|(_, r)| r.id);
    for (n, r) in &res {
        let _ = writeln!(s, "{indent}pub const RES_{n}: u32 = {};", r.id);
    }
    let _ = writeln!(
        s,
        "{indent}/// The resources of a module's `uses` in the order of their ids: (id, name)."
    );
    let _ = writeln!(
        s,
        "{indent}pub const RESOURCES: [(u32, &str); {}] = [",
        res.len()
    );
    for (n, _) in &res {
        let _ = writeln!(s, "{indent}    (RES_{n}, {:?}),", n.to_lowercase());
    }
    let _ = writeln!(s, "{indent}];");
    s
}

/// `runtime/core/src/rs/src/package/gen_services.rs`: the room of the row table, one cell for each file that can provide a service at once.
fn rust_services(_sdk: &Sdk) -> String {
    let mut s = format!("// {HEADER}\n\n");
    s.push_str("use dkrt_abi::provider::ProviderHandle;\n\n");
    s.push_str("/// The length of the row table: room for `PROVIDER_MAX` rows of loaded service files.\npub const ROWS_LEN: usize = dkrt_sdk::PROVIDER_MAX;\n\n");
    s.push_str("/// The row table: the loaded rows, in callback order (written by `provider_rows.rs` only; the empty tail is not part of any table).\npub static mut ROWS: [ProviderHandle; ROWS_LEN] = [ProviderHandle::EMPTY; ROWS_LEN];\n");
    s
}

/// `packages/dkneeds/src/gen_limits.rs`: the format limits as `u32`. The `.dkm` header is `HEADER` here (`dkneeds::HEADER`).
fn rust_limits(sdk: &Sdk) -> String {
    let mut s = format!("// {HEADER}\n\n");
    for (n, v) in format_limits(sdk) {
        let n = if n == "DKM_HEADER" { "HEADER" } else { n };
        let _ = writeln!(s, "pub const {n}: u32 = {v};");
    }
    s.push('\n');
    for c in &sdk.format.consts {
        if let Some(d) = &c.doc {
            let _ = writeln!(s, "/// {d}");
        }
        let _ = writeln!(s, "pub const {}: u32 = {};", c.name, c.value);
    }
    s.push('\n');
    s.push_str(&records_consts(sdk, ""));
    s.push('\n');
    s.push_str(&contract_mod(
        "fx",
        "DK_FX",
        &sdk.fx.consts,
        &sdk.fx.fx_in,
        &sdk.fx.desc,
    ));
    s.push('\n');
    s.push_str(&contract_mod(
        "machine",
        "DK",
        &sdk.machine.consts,
        &sdk.machine.voice_in,
        &sdk.machine.desc,
    ));
    s.push('\n');
    s.push_str("/// The effect routes of `[page] consts` (`DK_ROUTE_*`), the ones a `.dkm` records.\npub mod page {\n");
    for c in sdk
        .page
        .consts
        .iter()
        .filter(|c| c.name.starts_with("DK_ROUTE_"))
    {
        let _ = writeln!(s, "    pub const {}: u32 = {};", c.name, c.value);
    }
    s.push_str("}\n");
    s
}

/// One module of the contract's numbers for Rust: the constants of `[fx]` or `[machine]`, then the byte and word offsets of the input
/// and desc fields (the names and values of the C header, `DK_FX_DESC_N_PARAMS`, `DK_FX_DESC_W_N_PARAMS`, ...).
fn contract_mod(
    name: &str,
    prefix: &str,
    consts: &[MachineConst],
    input: &[String],
    desc: &[String],
) -> String {
    let mut s = format!(
        "/// The `[{name}]` contract of sdk/sdk.toml (the numbers of <dk/gen/{name}_consts.h>).\npub mod {name} {{\n"
    );
    for c in consts {
        let _ = writeln!(s, "    pub const {}: u32 = {};", c.name, c.value);
    }
    for (kind, fields) in [("IN", input), ("DESC", desc)] {
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(
                s,
                "    pub const {prefix}_{kind}_{}: u32 = {};",
                f.to_uppercase(),
                i * 4
            );
        }
        let _ = writeln!(
            s,
            "    pub const {prefix}_{kind}_BYTES: u32 = {};",
            fields.len() * 4
        );
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(
                s,
                "    pub const {prefix}_{kind}_W_{}: u32 = {i};",
                f.to_uppercase()
            );
        }
        let _ = writeln!(
            s,
            "    pub const {prefix}_{kind}_WORDS: u32 = {};",
            fields.len()
        );
    }
    s.push_str("}\n");
    s
}
/// The contract maxima of the capacity limits: `[limits.max]` of `sdk/sdk.toml`. A device's `[limits]` value (and its `[digikit]`
/// `dsp_area_bytes`) may not exceed them; `patchkit gen` refuses it (`devgen`).
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LimitsMax {
    pub modules: u64,
    pub map_entries: u64,
    pub fx_slots: u64,
    pub send_slots: u64,
    pub dsp_area_bytes: u64,
    pub param_rows: u64,
    pub page_rows: u64,
    pub machine_rows: u64,
    pub stage_bytes: u64,
    pub machine_types: u64,
    pub machine_pages: u64,
    pub shortcut_bindings: u64,
}

/// The value of the `[limits.max]` key `key`.
fn limits_max_value(m: &LimitsMax, key: &str) -> Option<u64> {
    Some(match key {
        "modules" => m.modules,
        "map_entries" => m.map_entries,
        "fx_slots" => m.fx_slots,
        "send_slots" => m.send_slots,
        "dsp_area_bytes" => m.dsp_area_bytes,
        "param_rows" => m.param_rows,
        "page_rows" => m.page_rows,
        "machine_rows" => m.machine_rows,
        "stage_bytes" => m.stage_bytes,
        "machine_types" => m.machine_types,
        "machine_pages" => m.machine_pages,
        "shortcut_bindings" => m.shortcut_bindings,
        _ => return None,
    })
}

/// `DK_PAGE_KNOBS` (`[page] knobs` in `sdk/sdk.toml`): the encoders on a page.
fn page_knobs_of(sdk: &Sdk) -> usize {
    sdk.page.knobs
}

/// `DK_PAGE_KNOBS` of the `sdk/sdk.toml` this crate was built with.
pub fn page_knobs() -> usize {
    page_knobs_of(&parse(include_str!("../../../sdk/sdk.toml")).expect("sdk/sdk.toml parses"))
}

/// `[keys]`: the logical key names in the order of their numbers.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeysToml {
    order: Vec<String>,
}

/// The logical key names of `[keys] order` of the `sdk/sdk.toml` this crate was built with: the first is `DK_KEY_` number 1.
pub fn key_order() -> Vec<String> {
    parse(include_str!("../../../sdk/sdk.toml"))
        .expect("sdk/sdk.toml parses")
        .keys
        .order
}

/// The contract maxima of the `sdk/sdk.toml` this crate was built with.
pub fn limits_max() -> LimitsMax {
    parse(include_str!("../../../sdk/sdk.toml"))
        .expect("sdk/sdk.toml parses")
        .limits
        .max
}

/// The slots of the hook stubs, in index order: the names of `[dsp.slots]` of the `sdk/sdk.toml` this crate was built with.
pub fn dsp_slot_names() -> Vec<String> {
    parse(include_str!("../../../sdk/sdk.toml"))
        .expect("sdk/sdk.toml parses")
        .dsp
        .slots
        .names
}

/// The words of the slot block of core/dsp-link (`[dsp.slots] words` of the `sdk/sdk.toml` this crate was built with).
pub fn dsp_slot_words() -> u32 {
    parse(include_str!("../../../sdk/sdk.toml"))
        .expect("sdk/sdk.toml parses")
        .dsp
        .slots
        .words
}

/// `[limits.max]` of a `sdk/sdk.toml` text (for the tests).
pub fn limits_max_of(text: &str) -> Result<LimitsMax> {
    Ok(parse(text)?.limits.max)
}

/// `[load]`: the load-result codes.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Load {
    status: BTreeMap<String, Status>,
    /// The state of a module of the boot selection (`[load.state]`).
    #[serde(default)]
    state: BTreeMap<String, State>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    code: u8,
    text: String,
}
/// The sample pool numbers: `[sample]` of `sdk/sdk.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SampleToml {
    /// Bins of `sample_pool_peaks`.
    peak_bins: u32,
    /// Most columns of `sample_pool_peaks_window`.
    window_max: u32,
    /// Entries of one pool.
    pool_entries: u32,
    /// The 32-bit words of `dk_sample_pool_entry`, in order.
    pool_entry: Vec<String>,
    /// The words of one control set, in order.
    pool_ctl: Vec<String>,
    /// The words reserved for one control set (at least `pool_ctl`).
    pool_ctl_words: u32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Status {
    code: i32,
    text: String,
}
/// The machine contract's numbers: `[machine]` of `sdk/sdk.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Machine {
    pub consts: Vec<MachineConst>,
    /// Field names of `struct dk_voice_in` in order (each field is 4 bytes).
    pub voice_in: Vec<String>,
    /// Field names of `struct dk_machine_desc` in order (each field is 4 bytes).
    pub desc: Vec<String>,
    /// The typed view that `sdk/include/dk/gen/machine.h` is written from.
    pub c: CView,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MachineConst {
    pub name: String,
    pub value: u32,
    /// Printed as a comment above the constant in the consts header.
    #[serde(default)]
    pub doc: Option<String>,
}

/// The FX contract's numbers: `[fx]` of `sdk/sdk.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fx {
    pub consts: Vec<MachineConst>,
    /// Field names of `struct dk_fx_in` in order (each field is 4 bytes).
    pub fx_in: Vec<String>,
    /// Field names of `struct dk_fx_desc` in order (each field is 4 bytes).
    pub desc: Vec<String>,
    /// The typed view that `sdk/include/dk/gen/fx.h` is written from.
    pub c: CView,
}

/// `[fx]` of a `sdk/sdk.toml` text (for the header test).
pub fn fx(text: &str) -> Result<Fx> {
    Ok(parse(text)?.fx)
}

/// `[machine]` of a `sdk/sdk.toml` text (for the header test).
pub fn machine(text: &str) -> Result<Machine> {
    Ok(parse(text)?.machine)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Runtime {
    version: String,
    /// The runtime version that introduced the header table of a `.dkm`.
    table: String,
    /// The runtime version that introduced local service registration.
    service_registration: String,
    /// The runtime version that first handles resident query exports separately.
    resident_query: String,
    /// The runtime version that first accepts a version 2 Workbench settings descriptor.
    workbench_typed: String,
    /// The runtime version that first accepts Workbench query tables and the MODULE_UI call verb.
    workbench_queries: String,
    /// The runtime version that first reads the `optional` bit of a `HOOKS` entry (`dkneeds::keys::HOOK_OPTIONAL`).
    optional_hooks: String,
}
/// The runtime version of a parsed file as (major, minor, patch).
fn runtime_parts(sdk: &Sdk) -> Result<(u8, u8, u8)> {
    let s = &sdk.runtime.version;
    let p: Vec<&str> = s.split('.').collect();
    if p.len() != 3 {
        return Err(err!(
            "{SOURCE}: runtime version {s:?}: expected major.minor.patch"
        ));
    }
    let mut v = [0u8; 3];
    for (i, x) in p.iter().enumerate() {
        v[i] = x.parse().map_err(|_| {
            err!("{SOURCE}: runtime version {s:?}: each part is a number from 0 to 255")
        })?;
    }
    Ok((v[0], v[1], v[2]))
}

/// "major.minor.patch" (each part 0 to 255) packed major << 16 | minor << 8 | patch.
fn parse_runtime(s: &str) -> std::result::Result<u32, String> {
    let p: Vec<&str> = s.split('.').collect();
    if p.len() != 3 {
        return Err("expected major.minor.patch".into());
    }
    let mut v = 0u32;
    for x in p {
        let n: u8 = x
            .parse()
            .map_err(|_| "each part is a number from 0 to 255".to_string())?;
        v = v << 8 | u32::from(n);
    }
    Ok(v)
}

fn pack_runtime((a, b, c): (u8, u8, u8)) -> u32 {
    u32::from(a) << 16 | u32::from(b) << 8 | u32::from(c)
}

/// The runtime version of the `sdk/sdk.toml` this crate was built with, packed major << 16 | minor << 8 | patch.
/// The runtime version that introduced the header table of a `.dkm` (`[runtime] table`), packed: the least version a packed module needs.
pub fn table_runtime() -> u32 {
    let sdk = parse(include_str!("../../../sdk/sdk.toml")).expect("sdk/sdk.toml parses");
    parse_runtime(&sdk.runtime.table).expect("sdk/sdk.toml [runtime] table")
}

/// Minimum runtime for packages using service registration metadata.
pub fn service_registration_runtime() -> u32 {
    parse_runtime(&sdk_embedded().runtime.service_registration)
        .expect("sdk/sdk.toml [runtime] service_registration")
}

/// Minimum runtime for a provider with a resident query export.
pub fn resident_query_runtime() -> u32 {
    parse_runtime(&sdk_embedded().runtime.resident_query)
        .expect("sdk/sdk.toml [runtime] resident_query")
}

/// Minimum runtime for a module whose Workbench settings descriptor is version 2.
pub fn workbench_typed_runtime() -> u32 {
    parse_runtime(&sdk_embedded().runtime.workbench_typed)
        .expect("sdk/sdk.toml [runtime] workbench_typed")
}

/// Minimum runtime for a module that declares Workbench queries.
pub fn workbench_queries_runtime() -> u32 {
    parse_runtime(&sdk_embedded().runtime.workbench_queries)
        .expect("sdk/sdk.toml [runtime] workbench_queries")
}

/// Minimum runtime for a service file with an `optional` hook (bit 23 of a `HOOKS` entry): an older loader reads the bit as part of the offset.
pub fn optional_hooks_runtime() -> u32 {
    parse_runtime(&sdk_embedded().runtime.optional_hooks)
        .expect("sdk/sdk.toml [runtime] optional_hooks")
}

pub fn embedded_runtime() -> u32 {
    let sdk = parse(include_str!("../../../sdk/sdk.toml")).expect("sdk/sdk.toml parses");
    pack_runtime(runtime_parts(&sdk).expect("sdk/sdk.toml runtime version"))
}

/// `[spans]`: the non-module owners of the runtime's profiling spans.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Spans {
    phases: Vec<String>,
    polls: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Log {
    f_error: u16,
    f_keep: u16,
    level_shift: u16,
    level_mask: u16,
    source_shift: u16,
    source_mask: u16,
    #[serde(default)]
    consts: BTreeMap<String, u32>,
    #[serde(default)]
    guard_kinds: BTreeMap<String, String>,
    kind: Vec<Kind>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Kind {
    id: u16,
    name: String,
    args: Vec<String>,
}

fn parse(text: &str) -> Result<Sdk> {
    let sdk: Sdk = toml::from_str(text).map_err(|e| err!("{SOURCE}: {e}"))?;
    let mut last = 0;
    for k in &sdk.log.kind {
        if k.id <= last {
            return Err(err!(
                "{SOURCE}: kind {} ({}) is not in ascending order",
                k.id,
                k.name
            ));
        }
        last = k.id;
        if k.args.len() != 5 {
            return Err(err!("{SOURCE}: kind {} ({}) needs 5 args", k.id, k.name));
        }
    }
    for (i, k) in sdk.log.kind.iter().enumerate() {
        if sdk.log.kind[..i].iter().any(|o| o.name == k.name) {
            return Err(err!("{SOURCE}: kind name {} twice", k.name));
        }
    }
    runtime_parts(&sdk)?;
    guards(&sdk)?;
    sample_checked(&sdk)?;
    registers_checked(&sdk)?;
    let p = &sdk.protocol;
    for (i, (n, v)) in p.commands.iter().enumerate() {
        if p.commands.iter().skip(i + 1).any(|(_, w)| w == v) {
            return Err(err!(
                "{SOURCE}: protocol command number {v:#04x} ({n}) twice"
            ));
        }
    }
    for (i, (n, [first, last])) in p.ranges.iter().enumerate() {
        if *first == 0 || first > last || *last > 0x3f {
            return Err(err!(
                "{SOURCE}: protocol range {n}: [{first:#04x}, {last:#04x}] is not inside 0x01..=0x3f"
            ));
        }
        let hit = |v: u8| v >= *first && v <= *last;
        if let Some((c, _)) = p.commands.iter().find(|(_, v)| hit(**v)) {
            return Err(err!("{SOURCE}: protocol range {n} holds the command {c}"));
        }
        if let Some((o, _)) = p
            .ranges
            .iter()
            .skip(i + 1)
            .find(|(_, [f, l])| f <= last && first <= l)
        {
            return Err(err!("{SOURCE}: protocol ranges {n} and {o} overlap"));
        }
    }
    for (i, (n, v)) in p.service.iter().enumerate() {
        if !p.ranges.values().any(|[f, l]| v >= f && v <= l) {
            return Err(err!(
                "{SOURCE}: protocol service command {n} ({v:#04x}) is in no range of [protocol.ranges]"
            ));
        }
        if p.service.iter().skip(i + 1).any(|(_, w)| w == v) {
            return Err(err!(
                "{SOURCE}: protocol service command number {v:#04x} ({n}) twice"
            ));
        }
    }
    for (i, (n, v)) in p.caps.iter().enumerate() {
        if *v > 31 {
            return Err(err!("{SOURCE}: protocol cap {n}: bit {v} is not below 32"));
        }
        if p.caps.iter().skip(i + 1).any(|(_, w)| w == v) {
            return Err(err!("{SOURCE}: protocol cap bit {v} ({n}) twice"));
        }
    }
    for (i, (n, k)) in sdk.capacity.kinds.iter().enumerate() {
        let v = k.id;
        if v == 0
            || sdk
                .capacity
                .kinds
                .iter()
                .skip(i + 1)
                .any(|(_, w)| w.id == v)
        {
            return Err(err!("{SOURCE}: capacity kind {v} ({n}) is 0 or twice"));
        }
        if k.fit && k.label.is_none() {
            return Err(err!("{SOURCE}: capacity kind {n}: a fit kind has a label"));
        }
    }
    match (
        parse_runtime(&sdk.runtime.table),
        parse_runtime(&sdk.runtime.version),
    ) {
        (Ok(t), Ok(v)) if t <= v && t >> 8 == v >> 8 => {}
        (Ok(t), Ok(v)) if t <= v => {
            return Err(err!(
                "{SOURCE}: [runtime] table {} has another MAJOR.MINOR than version {}: the loader accepts only the MAJOR and MINOR of its own runtime, so a module that links nothing newer needs `table` raised with `version` at every MINOR",
                sdk.runtime.table,
                sdk.runtime.version
            ));
        }
        _ => {
            return Err(err!(
                "{SOURCE}: [runtime] table is not a version, or is newer than version"
            ));
        }
    }
    let registration = parse_runtime(&sdk.runtime.service_registration)?;
    let version = parse_runtime(&sdk.runtime.version)?;
    if registration > version {
        return Err(err!(
            "{SOURCE}: [runtime] service_registration is newer than version"
        ));
    }
    let query = parse_runtime(&sdk.runtime.resident_query)?;
    if query < registration || query > version {
        return Err(err!(
            "{SOURCE}: [runtime] resident_query must be between service_registration and version"
        ));
    }
    let typed = parse_runtime(&sdk.runtime.workbench_typed)?;
    if typed < query || typed > version {
        return Err(err!(
            "{SOURCE}: [runtime] workbench_typed must be between resident_query and version"
        ));
    }
    let queries = parse_runtime(&sdk.runtime.workbench_queries)?;
    if queries < typed || queries > version {
        return Err(err!(
            "{SOURCE}: [runtime] workbench_queries must be between workbench_typed and version"
        ));
    }
    let optional = parse_runtime(&sdk.runtime.optional_hooks)?;
    if optional < queries || optional > version {
        return Err(err!(
            "{SOURCE}: [runtime] optional_hooks must be between workbench_queries and version"
        ));
    }
    for (i, (n, k)) in sdk.records.kinds.iter().enumerate() {
        if k.id == 0
            || k.len < 8
            || k.len % 4 != 0
            || !sdk.service.iter().any(|d| d.name == k.service)
            || sdk
                .records
                .kinds
                .iter()
                .skip(i + 1)
                .any(|(_, w)| w.id == k.id)
        {
            return Err(err!(
                "{SOURCE}: record kind {n}: the number is 0 or twice, the length is not a multiple of 4 from 8, or the service is not a [[service]]"
            ));
        }
    }
    for (i, (n, r)) in sdk.records.resources.iter().enumerate() {
        if r.id == 0
            || sdk
                .records
                .resources
                .iter()
                .skip(i + 1)
                .any(|(_, w)| w.id == r.id)
            || r.capacity
                .as_ref()
                .is_some_and(|c| !sdk.capacity.kinds.contains_key(c))
        {
            return Err(err!(
                "{SOURCE}: resource {n}: the number is 0 or twice, or its capacity kind is unknown"
            ));
        }
    }
    let st = &sdk.settings;
    if st.copies != 2 || st.sectors == 0 || st.key_max == 0 || st.key_max > 255 || st.value_max == 0
    {
        return Err(err!(
            "{SOURCE}: [settings] needs 2 copies, a size, a key limit of 1 to 255 and a value limit"
        ));
    }
    // a record holds its header (18 bytes), one entry of the longest key and the longest value must fit in a copy
    if u64::from(st.sectors) * 512 < 18 + 3 + u64::from(st.key_max) + u64::from(st.value_max) {
        return Err(err!(
            "{SOURCE}: [settings] a copy is too small for one entry of the longest key and value"
        ));
    }
    for (i, k) in st.key.iter().enumerate() {
        if !["u8", "route", "u8x16"].contains(&k.value.as_str()) {
            return Err(err!(
                "{SOURCE}: [[settings.key]] {}: unknown value kind {}",
                k.prefix,
                k.value
            ));
        }
        if k.prefix.is_empty()
            || !k.prefix.ends_with('/')
            || st.key[..i].iter().any(|o| o.prefix == k.prefix)
        {
            return Err(err!(
                "{SOURCE}: [[settings.key]] prefix {:?} is empty, does not end in / or is twice",
                k.prefix
            ));
        }
    }
    for (i, (n, s)) in sdk.load.state.iter().enumerate() {
        if sdk
            .load
            .state
            .iter()
            .skip(i + 1)
            .any(|(_, t)| t.code == s.code)
        {
            return Err(err!("{SOURCE}: load state code {} ({n}) twice", s.code));
        }
    }
    for (what, table) in [("protocol", &p.status), ("load", &sdk.load.status)] {
        for (i, (n, s)) in table.iter().enumerate() {
            if s.code >= 0 || (what == "protocol" && s.code < -128) {
                return Err(err!(
                    "{SOURCE}: {what} status {n}: code {} out of range",
                    s.code
                ));
            }
            if table.iter().skip(i + 1).any(|(_, t)| t.code == s.code) {
                return Err(err!("{SOURCE}: {what} status code {} ({n}) twice", s.code));
            }
        }
    }
    check_views(&sdk)?;
    Ok(sdk)
}

/// The statuses in the order of their codes, from -1 down.
fn by_code(t: &BTreeMap<String, Status>) -> Vec<(&String, &Status)> {
    let mut v: Vec<_> = t.iter().collect();
    v.sort_by_key(|(_, s)| -s.code);
    v
}

/// The (name, value) pairs of a table in value order.
fn by_value<T: Ord + Copy>(t: &BTreeMap<String, T>) -> Vec<(&String, T)> {
    let mut v: Vec<_> = t.iter().map(|(n, x)| (n, *x)).collect();
    v.sort_by_key(|(_, x)| *x);
    v
}

/// The protocol's Rust constants, one per line with `indent`; the statuses have type `status_ty`.
fn proto_consts(sdk: &Sdk, indent: &str, status_ty: &str) -> String {
    let p = &sdk.protocol;
    let mut s = String::new();
    let _ = writeln!(s, "{indent}pub const VERSION: u8 = {};", p.version);
    for (n, v) in p.limits.all() {
        let _ = writeln!(s, "{indent}pub const {n}: usize = {v};");
    }
    for (n, v) in by_value(&p.commands) {
        let _ = writeln!(s, "{indent}pub const CMD_{n}: u8 = {v:#04x};");
    }
    for (n, v) in by_value(&p.service) {
        let _ = writeln!(s, "{indent}pub const SVC_{n}: u8 = {v:#04x};");
    }
    for (n, st) in by_code(&p.status) {
        let _ = writeln!(s, "{indent}pub const {n}: {status_ty} = {};", st.code);
    }
    for (n, bit) in by_value(&p.caps) {
        let _ = writeln!(s, "{indent}pub const CAP_{n}: u32 = 1 << {bit};");
    }
    for (n, k) in by_value(&kind_ids(sdk)) {
        let _ = writeln!(s, "{indent}pub const CAPK_{n}: u8 = {k};");
    }
    let _ = writeln!(
        s,
        "{indent}/// Every CAPACITY kind in the order of its number: the runtime answers each one."
    );
    let ids = kind_ids(sdk);
    let kinds = by_value(&ids);
    let _ = writeln!(s, "{indent}pub const CAP_KINDS: [u8; {}] = [", kinds.len());
    for (n, _) in &kinds {
        let _ = writeln!(s, "{indent}    CAPK_{n},");
    }
    let _ = writeln!(s, "{indent}];");
    let _ = writeln!(
        s,
        "{indent}/// The `name_hash` of `cap_<kind>` (the kind name in lower case) for each kind of `CAP_KINDS`: the name of the `[[info]]` entry of the image's info table that gives the kind's limit when no service answers (docs/PATCHING.md)."
    );
    let _ = writeln!(
        s,
        "{indent}pub const CAP_INFO_HASHES: [u32; {}] = [",
        kinds.len()
    );
    for (n, _) in &kinds {
        let _ = writeln!(
            s,
            "{indent}    {:#010x},",
            dkneeds::keys::name_hash(&format!("cap_{}", n.to_lowercase()))
        );
    }
    let _ = writeln!(s, "{indent}];");
    let _ = writeln!(
        s,
        "{indent}/// The most a kind's limit may report (`ceiling` of the kind, a key of `[limits.max]`): the size of the arrays that hold its rows. `u32::MAX`: none."
    );
    for (n, _) in &kinds {
        if let Some(key) = &sdk.capacity.kinds[*n].ceiling {
            let c = limits_max_value(&sdk.limits.max, key).unwrap_or(0);
            let _ = writeln!(s, "{indent}pub const CAPMAX_{n}: u32 = {c};");
        }
    }
    let _ = writeln!(
        s,
        "{indent}pub const CAP_CEILING: [u32; {}] = [",
        kinds.len()
    );
    for (n, _) in &kinds {
        let c = match &sdk.capacity.kinds[*n].ceiling {
            None => u32::MAX as u64,
            Some(key) => limits_max_value(&sdk.limits.max, key).unwrap_or_else(|| {
                panic!("capacity kind {n}: ceiling {key:?} is no key of [limits.max]")
            }),
        };
        let _ = writeln!(s, "{indent}    {c},");
    }
    let _ = writeln!(s, "{indent}];");
    let mut fit: Vec<_> = sdk.capacity.kinds.iter().filter(|(_, k)| k.fit).collect();
    fit.sort_by_key(|(_, k)| k.id);
    let _ = writeln!(
        s,
        "{indent}/// The resources a fit looks at: name, kind and what a person calls it."
    );
    let _ = writeln!(
        s,
        "{indent}pub const CAP_FIT: [(&str, u8, &str); {}] = [",
        fit.len()
    );
    for (n, k) in &fit {
        let _ = writeln!(
            s,
            "{indent}    ({n:?}, CAPK_{n}, {:?}),",
            k.label.as_deref().unwrap_or("")
        );
    }
    let _ = writeln!(s, "{indent}];");
    let _ = writeln!(
        s,
        "{indent}/// The command ranges a module may register, as (first, last)."
    );
    let _ = writeln!(
        s,
        "{indent}pub const RANGES: [(u8, u8); {}] = [",
        p.ranges.len()
    );
    for (n, [first, last]) in &p.ranges {
        let _ = writeln!(s, "{indent}    ({first:#04x}, {last:#04x}), // {n}");
    }
    let _ = writeln!(s, "{indent}];");
    for (n, [first, last]) in &p.ranges {
        let _ = writeln!(
            s,
            "{indent}pub const RANGE_{}: (u8, u8) = ({first:#04x}, {last:#04x});",
            n.to_uppercase()
        );
    }
    s
}

fn guards(sdk: &Sdk) -> Result<Vec<(u32, &str)>> {
    let mut v = Vec::new();
    for (k, name) in &sdk.log.guard_kinds {
        let id: u32 = k
            .parse()
            .map_err(|_| err!("{SOURCE}: guard_kinds key {k} is not a number"))?;
        v.push((id, name.as_str()));
    }
    v.sort();
    Ok(v)
}

fn rust(sdk: &Sdk) -> String {
    let mut s = format!("// {HEADER}\n\n");
    let rv = runtime_parts(sdk).expect("parse checked the runtime version");
    let _ = writeln!(s, "// {}.{}.{}", rv.0, rv.1, rv.2);
    let _ = writeln!(
        s,
        "pub const RUNTIME_VERSION: u32 = {:#08x};\n",
        pack_runtime(rv)
    );
    s.push_str("pub mod logk {\n");
    for k in &sdk.log.kind {
        let _ = writeln!(s, "    pub const {}: u16 = {};", k.name, k.id);
    }
    let mut consts: Vec<(&String, &u32)> = sdk.log.consts.iter().collect();
    consts.sort_by_key(|(n, v)| (**v, (*n).clone()));
    for (n, v) in consts {
        let _ = writeln!(s, "    pub const {n}: u32 = {v};");
    }
    let l = &sdk.log;
    for (n, v) in [
        ("F_ERROR", l.f_error),
        ("F_KEEP", l.f_keep),
        ("LEVEL_SHIFT", l.level_shift),
        ("LEVEL_MASK", l.level_mask),
        ("SOURCE_SHIFT", l.source_shift),
        ("SOURCE_MASK", l.source_mask),
    ] {
        let _ = writeln!(s, "    pub const {n}: u16 = {v};");
    }
    for (i, n) in LEVELS.iter().enumerate() {
        let _ = writeln!(s, "    pub const L_{}: u16 = {i};", n.to_uppercase());
    }
    s.push_str("}\n\n/// Format and table limits (`[limits.max]` and `DK_PAGE_KNOBS`): array sizes of the runtime.\npub mod limits {\n");
    let m = &sdk.limits.max;
    let _ = writeln!(s, "    pub const SEL_MAX: usize = {};", m.modules);
    let _ = writeln!(s, "    pub const MAP_N: usize = {};", m.map_entries);
    let _ = writeln!(
        s,
        "    pub const MACHINE_TYPES: usize = {};",
        m.machine_types
    );
    let _ = writeln!(
        s,
        "    pub const MACHINE_PAGES: usize = {};",
        m.machine_pages
    );
    let _ = writeln!(
        s,
        "    pub const SHORTCUT_BINDINGS: usize = {};",
        m.shortcut_bindings
    );
    let _ = writeln!(s, "    pub const MACHINE_ROWS: usize = {};", m.machine_rows);
    let _ = writeln!(s, "    pub const PARAM_ROWS: usize = {};", m.param_rows);
    let _ = writeln!(s, "    pub const PAGE_ROWS: usize = {};", m.page_rows);
    let _ = writeln!(s, "    pub const STAGE_BYTES: usize = {};", m.stage_bytes);
    let _ = writeln!(
        s,
        "    pub const PAGE_KNOBS: usize = {};",
        page_knobs_of(sdk)
    );
    s.push_str("}\n\n");
    s.push_str("/// The record kinds of the `register` section and the resources of `uses` (`[records]`).\npub mod records {\n");
    s.push_str(&records_consts(sdk, "    "));
    s.push_str("}\n\n");
    s.push_str("/// The logical keys (`[keys] order`), numbered as `dk_key` of <dk/gen/keys.h> is: `NONE` is 0, the names follow from 1.\npub mod keys {\n    pub const NONE: u32 = 0;\n");
    for (i, n) in sdk.keys.order.iter().enumerate() {
        let _ = writeln!(s, "    pub const {n}: u32 = {};", i + 1);
    }
    s.push_str("}\n\n");
    s.push_str(&rust_sample_pool(sdk));
    s.push_str(&rust_settings(sdk));
    s.push_str("\npub mod proto {\n");
    s.push_str(&proto_consts(sdk, "    ", "i32"));
    s.push_str("}\n\npub mod load {\n");
    for (n, st) in by_code(&sdk.load.status) {
        let _ = writeln!(s, "    pub const {n}: i32 = {};", st.code);
    }
    for (n, st) in by_value(&states_of(sdk)) {
        let _ = writeln!(s, "    pub const STATE_{n}: u8 = {st};");
    }
    s.push_str("}\n");
    s
}

/// The module states of `[load.state]`, name to code.
fn states_of(sdk: &Sdk) -> BTreeMap<String, u8> {
    sdk.load
        .state
        .iter()
        .map(|(n, s)| (n.clone(), s.code))
        .collect()
}

/// The sample pool layout (`[sample]`), for `gen_sdk.rs`: word offsets of `dk_sample_pool_entry` and of one control set.
fn rust_sample_pool(sdk: &Sdk) -> String {
    let m = &sdk.sample;
    let mut s = String::from(
        "/// The sample pool layout (`[sample]`): entries, word offsets of an entry and of a control set.\npub mod sample_pool {\n",
    );
    let _ = writeln!(s, "    pub const ENTRIES: usize = {};", m.pool_entries);
    let _ = writeln!(
        s,
        "    pub const ENTRY_WORDS: usize = {};",
        m.pool_entry.len()
    );
    for (i, f) in m.pool_entry.iter().enumerate() {
        let _ = writeln!(s, "    pub const W_{}: usize = {i};", f.to_uppercase());
    }
    for (i, f) in m.pool_ctl.iter().enumerate() {
        let _ = writeln!(s, "    pub const CTL_{}: usize = {i};", f.to_uppercase());
    }
    let _ = writeln!(s, "    pub const CTL_WORDS: usize = {};", m.pool_ctl_words);
    s.push_str("}\n\n");
    s
}

/// The settings record's constants (`[settings]`), for `gen_sdk.rs`.
fn rust_settings(sdk: &Sdk) -> String {
    let st = &sdk.settings;
    let mut s = String::from(
        "/// The settings record (`[settings]`): the area of one copy, the key and value limits and the keys by owner.\npub mod settings {\n",
    );
    let _ = writeln!(s, "    pub const SECTORS: u32 = {};", st.sectors);
    let _ = writeln!(s, "    pub const COPIES: u32 = {};", st.copies);
    let _ = writeln!(s, "    pub const KEY_MAX: usize = {};", st.key_max);
    let _ = writeln!(s, "    pub const VALUE_MAX: usize = {};", st.value_max);
    s.push_str("    /// (prefix, how a host reader decodes the value)\n");
    let _ = writeln!(
        s,
        "    pub const KEYS: [(&str, &str); {}] = [",
        st.key.len()
    );
    for k in &st.key {
        let _ = writeln!(s, "        ({:?}, {:?}),", k.prefix, k.value);
    }
    s.push_str("    ];\n}\n");
    s
}

/// One `code: (name, text),` line of a Python status table (expanded when it is wider than `PY_WIDTH`).
fn py_status(s: &mut String, name: &str, st: &Status) {
    let one = format!("    {}: ({name:?}, {:?}),", st.code, st.text);
    if one.chars().count() <= PY_WIDTH {
        s.push_str(&one);
        s.push('\n');
    } else {
        let _ = writeln!(
            s,
            "    {}: (\n        {name:?},\n        {:?},\n    ),",
            st.code, st.text
        );
    }
}

/// `tools/device/dkproto.py`: the protocol numbers and the status texts.
fn python_proto(sdk: &Sdk) -> String {
    let p = &sdk.protocol;
    let mut s = format!("# {HEADER}\n\n");
    let _ = writeln!(s, "VERSION = {}", p.version);
    for (n, v) in p.limits.all() {
        let _ = writeln!(s, "{n} = {v}");
    }
    s.push_str("\n# the .dkm loader's format limits ([limits.format])\n");
    for (n, v) in format_limits(sdk) {
        let _ = writeln!(s, "{n} = {v}");
    }
    let _ = writeln!(s, "H_ROLE = {}", header_const(sdk, "H_ROLE"));
    s.push('\n');
    s.push_str("# the record kinds of a .dkm ([records.kinds])\nRECORD_KIND: dict[str, int] = {\n");
    let mut kinds: Vec<_> = sdk.records.kinds.iter().collect();
    kinds.sort_by_key(|(_, k)| k.id);
    for (n, k) in &kinds {
        let _ = writeln!(s, "    {n:?}: {},", k.id);
    }
    s.push_str("}\n\n# the resources of a module's uses ([records.resources])\nRESOURCE: dict[str, int] = {\n");
    let mut res: Vec<_> = sdk.records.resources.iter().collect();
    res.sort_by_key(|(_, r)| r.id);
    for (n, r) in &res {
        let _ = writeln!(s, "    {n:?}: {},", r.id);
    }
    s.push_str("}\n\n");
    s.push_str("CMD: dict[str, int] = {\n");
    for (n, v) in by_value(&p.commands) {
        let _ = writeln!(s, "    {n:?}: 0x{v:02X},");
    }
    s.push_str("}\n");
    for (n, v) in by_value(&p.commands) {
        let _ = writeln!(s, "CMD_{n} = 0x{v:02X}");
    }
    s.push_str("\nSERVICE_CMD: dict[str, int] = {\n");
    for (n, v) in by_value(&p.service) {
        let _ = writeln!(s, "    {n:?}: 0x{v:02X},");
    }
    s.push_str("}\n");
    s.push_str("\nSTATUS: dict[int, tuple[str, str]] = {\n");
    for (n, st) in by_code(&p.status) {
        py_status(&mut s, n, st);
    }
    s.push_str("}\n\nLOAD_STATUS: dict[int, tuple[str, str]] = {\n");
    for (n, st) in by_code(&sdk.load.status) {
        py_status(&mut s, n, st);
    }
    s.push_str("}\n\nCAP: dict[str, int] = {\n");
    for (n, bit) in by_value(&p.caps) {
        let _ = writeln!(s, "    {n:?}: {bit},");
    }
    s.push_str("}\n\nRANGES: dict[str, tuple[int, int]] = {\n");
    for (n, [first, last]) in &p.ranges {
        let _ = writeln!(s, "    {n:?}: (0x{first:02X}, 0x{last:02X}),");
    }
    s.push_str("}\n");
    s.push_str("\nCAPACITY_KINDS: dict[str, int] = {\n");
    for (n, k) in by_value(&kind_ids(sdk)) {
        let _ = writeln!(s, "    {n:?}: {k},");
    }
    let st = &sdk.settings;
    let _ = write!(
        s,
        "}}\n\nSETTINGS_SECTORS = {}  # one copy of the settings record\nSETTINGS_COPIES = {}\nSETTINGS_KEY_MAX = {}\nSETTINGS_VALUE_MAX = {}\n",
        st.sectors, st.copies, st.key_max, st.value_max
    );
    s.push_str("\n# (prefix, how a host reader decodes the value)\nSETTINGS_KEYS: tuple[tuple[str, str], ...] = (\n");
    for k in &st.key {
        let _ = writeln!(s, "    ({:?}, {:?}),", k.prefix, k.value);
    }
    s.push_str(")\n");
    s
}

/// `packages/dkupload/src/gen_proto.rs`: the protocol numbers for the host client (statuses as `i8`, as `Status::code` has them).
fn rust_proto(sdk: &Sdk) -> String {
    let mut s = format!("// {HEADER}\n\n#![allow(dead_code)]\n\n");
    s.push_str(&proto_consts(sdk, "", "i8"));
    s
}

/// The `[handle] services` that the runtime image provides itself: those that are not a `[[service]]` supplied by a `.dks`.
fn runtime_service_names(sdk: &Sdk) -> Vec<&str> {
    sdk.handle
        .services
        .iter()
        .map(String::as_str)
        .filter(|n| !sdk.service.iter().any(|d| d.name == *n))
        .collect()
}

/// `packages/dk-session/src/gen_proto.ts`: the protocol numbers and status texts for the TypeScript client. Written as Prettier prints it
/// (the web workspace is checked with `prettier --check`).
fn ts_proto(sdk: &Sdk) -> String {
    let p = &sdk.protocol;
    let mut s = format!(
        "// {HEADER}\n\nexport const PROTO_VERSION = {};\n",
        p.version
    );
    for (n, v) in p.limits.all() {
        let _ = writeln!(s, "export const {n} = {v};");
    }
    s.push_str("\n/** The `.dkm` loader's format limits (`[limits.format]`). */\n");
    for (n, v) in format_limits(sdk) {
        let _ = writeln!(s, "export const {n} = {v};");
    }
    let _ = writeln!(s, "export const H_ROLE = {};", header_const(sdk, "H_ROLE"));
    s.push_str(
        "\n/** The services the runtime image provides itself: the names of `[handle] services` that no `.dks` provider supplies (a `[[service]]` without `rust` and with no static row). A module's NEEDS may name them; every other name needs a `.dks`. */\n",
    );
    let names: Vec<String> = runtime_service_names(sdk)
        .iter()
        .map(|n| format!("'{n}'"))
        .collect();
    let one = format!(
        "export const RUNTIME_SERVICE_NAMES = [{}];",
        names.join(", ")
    );
    if one.chars().count() <= TS_WIDTH {
        let _ = writeln!(s, "{one}");
    } else {
        s.push_str("export const RUNTIME_SERVICE_NAMES = [\n");
        for n in &names {
            let _ = writeln!(s, "  {n},");
        }
        s.push_str("];\n");
    }
    s.push_str("\n/** The record kinds of a `.dkm` (`[records.kinds]`). */\nexport const RECORD_KIND = {\n");
    let mut kinds: Vec<_> = sdk.records.kinds.iter().collect();
    kinds.sort_by_key(|(_, k)| k.id);
    for (n, k) in &kinds {
        let _ = writeln!(s, "  {n}: {},", k.id);
    }
    s.push_str("} as const;\n\n/** The resources of a module's `uses` (`[records.resources]`). */\nexport const RESOURCE = {\n");
    let mut res: Vec<_> = sdk.records.resources.iter().collect();
    res.sort_by_key(|(_, r)| r.id);
    for (n, r) in &res {
        let _ = writeln!(s, "  {n}: {},", r.id);
    }
    s.push_str("} as const;\n\n");
    s.push_str("export const CMD = {\n");
    for (n, v) in by_value(&p.commands) {
        let _ = writeln!(s, "  {n}: {v:#04x},");
    }
    s.push_str("} as const;\n\n");
    s.push_str("/** The commands of run-time service modules (`[protocol.service]`). */\nexport const SERVICE_CMD = {\n");
    for (n, v) in by_value(&p.service) {
        let _ = writeln!(s, "  {n}: {v:#04x},");
    }
    s.push_str("} as const;\n\n");
    for (name, table) in [("STATUS", &p.status), ("LOAD_STATUS", &sdk.load.status)] {
        let _ = writeln!(
            s,
            "/** [code, name, text] */\nexport const {name}: [number, string, string][] = ["
        );
        for (n, st) in by_code(table) {
            let one = format!("  [{}, '{n}', {}],", st.code, ts_str(&st.text));
            if one.chars().count() <= TS_WIDTH {
                s.push_str(&one);
                s.push('\n');
            } else {
                let _ = writeln!(
                    s,
                    "  [\n    {},\n    '{n}',\n    {},\n  ],",
                    st.code,
                    ts_str(&st.text)
                );
            }
        }
        s.push_str("];\n\n");
    }
    s.push_str("/** The state of a module of the boot selection (LOADS v2): [code, name, text] */\nexport const LOAD_STATE: [number, string, string][] = [\n");
    let mut states: Vec<_> = sdk.load.state.iter().collect();
    states.sort_by_key(|(_, st)| st.code);
    for (n, st) in states {
        let one = format!("  [{}, '{n}', {}],", st.code, ts_str(&st.text));
        if one.chars().count() <= TS_WIDTH {
            s.push_str(&one);
            s.push('\n');
        } else {
            let _ = writeln!(
                s,
                "  [\n    {},\n    '{n}',\n    {},\n  ],",
                st.code,
                ts_str(&st.text)
            );
        }
    }
    s.push_str("];\n\n");
    s.push_str("export const CAP = {\n");
    for (n, bit) in by_value(&p.caps) {
        let _ = writeln!(s, "  {n}: {bit},");
    }
    s.push_str("} as const;\n\n/** The command numbers a module may register: [first, last]. */\nexport const RANGES = {\n");
    for (n, [first, last]) in &p.ranges {
        let _ = writeln!(s, "  {n}: [{first:#04x}, {last:#04x}],");
    }
    s.push_str("} as const;\n\nexport const CAPACITY_KINDS = {\n");
    for (n, k) in by_value(&kind_ids(sdk)) {
        let _ = writeln!(s, "  {n}: {k},");
    }
    s.push_str("} as const;\n\n/** What a person calls a capacity kind a fit looks at, by kind number. */\nexport const CAPACITY_LABELS: Record<number, string> = {\n");
    let mut named: Vec<_> = sdk
        .capacity
        .kinds
        .values()
        .filter(|k| k.label.is_some())
        .collect();
    named.sort_by_key(|k| k.id);
    for k in named {
        let _ = writeln!(
            s,
            "  {}: {},",
            k.id,
            ts_str(k.label.as_deref().unwrap_or(""))
        );
    }
    s.push_str("};\n\n/** The `kind` of a LOG event. */\nexport const LOG_KIND = {\n");
    for k in &sdk.log.kind {
        let _ = writeln!(s, "  {}: {},", k.name, k.id);
    }
    s.push_str(
        "} as const;\n\n/** The kind of a LOG event by id: its name and the names of its five arguments (\"-\": not used). */\nexport const LOG_KINDS: Record<number, [string, [string, string, string, string, string]]> = {\n",
    );
    for k in &sdk.log.kind {
        let args: Vec<String> = k.args.iter().map(|a| ts_str(a)).collect();
        let args = args.join(", ");
        let one = format!("  {}: [{}, [{args}]],", k.id, ts_str(&k.name));
        if one.chars().count() <= TS_WIDTH {
            s.push_str(&one);
            s.push('\n');
        } else {
            let _ = writeln!(
                s,
                "  {}: [\n    {},\n    [{args}],\n  ],",
                k.id,
                ts_str(&k.name)
            );
        }
    }
    s.push_str("};\n\n/** `MACHINE_FAULT` argument 1, low byte: what the DSP guard found. */\nexport const GUARD_KINDS: Record<number, string> = {\n");
    for (id, name) in guards(sdk).expect("parse checked the guard kinds") {
        let _ = writeln!(s, "  {id}: {},", ts_str(name));
    }
    let l = &sdk.log;
    let _ = write!(
        s,
        "}};\n\n/** The `flags` word of a LOG event: the error bit, the keep bit, and the level and the source (module record index + 1, 0 = the runtime) as shift and mask. */\nexport const LOG_FLAGS = {{\n  ERROR: {},\n  KEEP: {},\n  LEVEL_SHIFT: {},\n  LEVEL_MASK: {},\n  SOURCE_SHIFT: {},\n  SOURCE_MASK: {},\n}} as const;\n\n",
        l.f_error, l.f_keep, l.level_shift, l.level_mask, l.source_shift, l.source_mask
    );
    let levels: Vec<String> = LEVELS.iter().map(|n| ts_str(n)).collect();
    let _ = writeln!(
        s,
        "/** The level names, by number. */\nexport const LOG_LEVELS = [{}] as const;",
        levels.join(", ")
    );
    let phases: Vec<String> = sdk.spans.phases.iter().map(|n| ts_str(n)).collect();
    let _ = write!(
        s,
        "\n/** The service tick phases of the profiling spans (owner `0x100 | p`), by number. */\nexport const SPAN_PHASES = [{}] as const;\n\n/** The poll slots of the profiling spans (owner `0x200 | i`). */\nexport const SPAN_POLLS = {};\n",
        phases.join(", "),
        sdk.spans.polls
    );
    s
}

/// `packages/dkbulk/src/gen_bulk.rs`: the bulk link's numbers (statuses of the upload protocol as `E_*`, load results as `L_*`, both `i16`).
fn rust_bulk(sdk: &Sdk) -> String {
    let b = &sdk.protocol.bulk;
    let mut s = format!("// {HEADER}\n\n#![allow(dead_code)]\n\n");
    let _ = writeln!(s, "pub const MAGIC: [u8; 4] = *b{:?};", b.magic);
    let _ = writeln!(s, "pub const REPLY_FLAG: u8 = {:#04x};", b.reply_flag);
    let _ = writeln!(s, "pub const HEADER: usize = {};", b.header);
    let _ = writeln!(s, "pub const DATA_MAX: usize = {};", b.data_max);
    let _ = writeln!(s, "pub const ALIGN: usize = {};", b.align);
    let _ = writeln!(s, "pub const VID: u16 = {:#06x};", b.vid);
    let _ = writeln!(s, "pub const CLASS: u8 = {:#04x};", b.class);
    let _ = writeln!(s, "pub const PACKET: usize = {};", b.packet);
    let _ = writeln!(s, "pub const NONCE_LEN: usize = {};", b.nonce_len);
    let _ = writeln!(s, "pub const FRAME_SLACK: usize = {};", b.frame_slack);
    for (n, v) in by_value(&b.commands) {
        let _ = writeln!(s, "pub const CMD_{n}: u8 = {v:#04x};");
    }
    for (n, v) in by_value(&b.flags) {
        let _ = writeln!(s, "pub const FLAG_{n}: u16 = {v:#06x};");
    }
    for (n, st) in by_code(&sdk.protocol.status) {
        let _ = writeln!(s, "pub const {n}: i16 = {};", st.code);
    }
    for (n, st) in by_code(&sdk.load.status) {
        let _ = writeln!(s, "pub const L_{n}: i16 = {};", st.code);
    }
    s
}

/// `packages/dk-session/src/gen_bulk.ts`: the same numbers for the TypeScript link, as Prettier prints them.
fn ts_bulk(sdk: &Sdk) -> String {
    let b = &sdk.protocol.bulk;
    let mut s = format!("// {HEADER}\n\n");
    let _ = writeln!(s, "export const BULK_MAGIC = '{}';", b.magic);
    let _ = writeln!(s, "export const BULK_REPLY_FLAG = {:#04x};", b.reply_flag);
    let _ = writeln!(s, "export const BULK_HEADER = {};", b.header);
    let _ = writeln!(s, "export const BULK_DATA_MAX = {};", b.data_max);
    let _ = writeln!(s, "export const BULK_ALIGN = {};", b.align);
    let _ = writeln!(s, "export const BULK_VID = {:#06x};", b.vid);
    let _ = writeln!(s, "export const BULK_CLASS = {:#04x};", b.class);
    let _ = writeln!(s, "export const BULK_PACKET = {};", b.packet);
    let _ = writeln!(s, "export const BULK_NONCE_LEN = {};", b.nonce_len);
    let _ = writeln!(s, "export const BULK_FRAME_SLACK = {};", b.frame_slack);
    s.push_str("\nexport const BULK_CMD = {\n");
    for (n, v) in by_value(&b.commands) {
        let _ = writeln!(s, "  {n}: {v:#04x},");
    }
    s.push_str("} as const;\n\n/** Bits of the `flags` word of a request header. */\nexport const BULK_FLAG = {\n");
    for (n, v) in by_value(&b.flags) {
        let _ = writeln!(s, "  {n}: {v:#06x},");
    }
    s.push_str("} as const;\n\n/** Reply statuses: the upload protocol's (`[protocol.status]`) and the load results (`[load.status]`, `L_` prefix). */\nexport const BULK_STATUS = {\n");
    for (n, st) in by_code(&sdk.protocol.status) {
        let _ = writeln!(s, "  {n}: {},", st.code);
    }
    for (n, st) in by_code(&sdk.load.status) {
        let _ = writeln!(s, "  L_{n}: {},", st.code);
    }
    s.push_str("} as const;\n");
    s
}

/// A single-quoted TypeScript string (Prettier's choice when the text has no single quote).
fn ts_str(text: &str) -> String {
    if text.contains('\'') {
        format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        format!("'{}'", text.replace('\\', "\\\\"))
    }
}

fn python(sdk: &Sdk) -> Result<String> {
    let mut s = format!("# {HEADER}\n\n");
    let rv = runtime_parts(sdk)?;
    let _ = writeln!(s, "RUNTIME_VERSION = ({}, {}, {})", rv.0, rv.1, rv.2);
    let _ = writeln!(s, "RUNTIME_PACKED = 0x{:06X}\n", pack_runtime(rv));
    s.push_str("KINDS: dict[int, tuple[str, tuple[str, str, str, str, str]]] = {\n");
    for k in &sdk.log.kind {
        let args: Vec<String> = k.args.iter().map(|a| format!("{a:?}")).collect();
        let args = args.join(", ");
        let one = format!("    {}: ({:?}, ({args})),", k.id, k.name);
        if one.chars().count() <= PY_WIDTH {
            s.push_str(&one);
            s.push('\n');
        } else {
            let _ = writeln!(
                s,
                "    {}: (\n        {:?},\n        ({args}),\n    ),",
                k.id, k.name
            );
        }
    }
    s.push_str("}\n");
    let g: Vec<String> = guards(sdk)?
        .iter()
        .map(|(id, n)| format!("{id}: {n:?}"))
        .collect();
    let one = format!("GUARD_KINDS: dict[int, str] = {{{}}}", g.join(", "));
    if one.chars().count() <= PY_WIDTH {
        let _ = writeln!(s, "{one}");
    } else {
        s.push_str("GUARD_KINDS: dict[int, str] = {\n");
        for e in &g {
            let _ = writeln!(s, "    {e},");
        }
        s.push_str("}\n");
    }
    let l = &sdk.log;
    for (n, v) in [
        ("F_ERROR", l.f_error),
        ("F_KEEP", l.f_keep),
        ("LEVEL_SHIFT", l.level_shift),
        ("LEVEL_MASK", l.level_mask),
        ("SOURCE_SHIFT", l.source_shift),
        ("SOURCE_MASK", l.source_mask),
    ] {
        let _ = writeln!(s, "{n} = {v}");
    }
    let levels: Vec<String> = LEVELS.iter().map(|n| format!("{n:?}")).collect();
    let _ = writeln!(s, "LEVELS = ({})", levels.join(", "));
    Ok(s)
}

/// `sdk/dsp/contract/dk_machine.inc`: `#define` lines, decimal values (the assembler upper-cases macro text, which breaks `0x` literals).
fn machine_inc(sdk: &Sdk) -> String {
    let m = &sdk.machine;
    let mut s = format!(
        "// {HEADER}\n// Decimal values: the assembler upper-cases macro text, which breaks `0x` literals after `+`.\n// The C view is sdk/include/dk/gen/machine.h.\n"
    );
    for c in &m.consts {
        let _ = writeln!(s, "#define {} {}", c.name, c.value);
    }
    for (prefix, fields) in [("IN", &m.voice_in), ("DESC", &m.desc)] {
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(s, "#define DK_{prefix}_{} {}", f.to_uppercase(), i * 4);
        }
        let _ = writeln!(s, "#define DK_{prefix}_BYTES {}", fields.len() * 4);
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(s, "#define DK_{prefix}_W_{} {i}", f.to_uppercase());
        }
        let _ = writeln!(s, "#define DK_{prefix}_WORDS {}", fields.len());
    }
    s
}

/// `sdk/dsp/contract/dk_fx.inc`: the same form as `dk_machine.inc` (`DK_FX_IN_*`, `DK_FX_DESC_*`).
fn fx_inc(sdk: &Sdk) -> String {
    let m = &sdk.fx;
    let mut s = format!(
        "// {HEADER}\n// Decimal values: the assembler upper-cases macro text, which breaks `0x` literals after `+`.\n// The C view is sdk/include/dk/gen/fx.h. Do not include it together with dk_machine.inc (DK_BLOCK is in both).\n"
    );
    for c in &m.consts {
        let _ = writeln!(s, "#define {} {}", c.name, c.value);
    }
    for (prefix, fields) in [("IN", &m.fx_in), ("DESC", &m.desc)] {
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(s, "#define DK_FX_{prefix}_{} {}", f.to_uppercase(), i * 4);
        }
        let _ = writeln!(s, "#define DK_FX_{prefix}_BYTES {}", fields.len() * 4);
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(s, "#define DK_FX_{prefix}_W_{} {i}", f.to_uppercase());
        }
        let _ = writeln!(s, "#define DK_FX_{prefix}_WORDS {}", fields.len());
    }
    s
}

/// The C header of a contract's numbers: guarded `#define` lines, then the enums, then the byte and word offsets of the fields.
/// `enums` lists (type name, test for the names of its members); the other constants are macros. The values are the ones of the
/// `.inc` file; a `_MAGIC` is printed in hex and `DK_LEVEL_BOUND_BITS` also as the float `DK_LEVEL_BOUND`.
fn c_consts(
    guard: &str,
    consts: &[MachineConst],
    enums: &[(&str, fn(&str) -> bool)],
    prefix: &str,
    structs: [(&str, &[String]); 2],
) -> String {
    let mut s = format!("/* {HEADER} */\n#ifndef {guard}\n#define {guard}\n\n");
    let in_enum = |n: &str| enums.iter().any(|(_, f)| f(n));
    for c in consts.iter().filter(|c| !in_enum(&c.name)) {
        if let Some(d) = &c.doc {
            let _ = writeln!(s, "/* {d} */");
        }
        if c.name.ends_with("_MAGIC") {
            let _ = writeln!(s, "#define {} 0x{:08x}u", c.name, c.value);
        } else {
            let _ = writeln!(s, "#define {} {}", c.name, c.value);
        }
        if c.name == "DK_LEVEL_BOUND_BITS" {
            let _ = writeln!(s, "#define DK_LEVEL_BOUND {:?}f", f32::from_bits(c.value));
        }
    }
    for (ty, f) in enums {
        for c in consts.iter().filter(|c| f(&c.name) && c.name == "DK_OK") {
            // <dk/core/module.h> defines DK_OK as a macro of the same value; the enumerator below takes over.
            let _ = writeln!(s, "\n#undef {}", c.name);
        }
        let _ = writeln!(s, "\ntypedef enum {{");
        for c in consts.iter().filter(|c| f(&c.name)) {
            if let Some(d) = &c.doc {
                let _ = writeln!(s, "    /* {d} */");
            }
            let _ = writeln!(s, "    {} = {},", c.name, c.value);
        }
        let _ = writeln!(s, "}} {ty};");
    }
    s.push('\n');
    for (name, fields) in structs {
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(s, "#define {prefix}{name}_{} {}", f.to_uppercase(), i * 4);
        }
        let _ = writeln!(s, "#define {prefix}{name}_BYTES {}", fields.len() * 4);
        for (i, f) in fields.iter().enumerate() {
            let _ = writeln!(s, "#define {prefix}{name}_W_{} {i}", f.to_uppercase());
        }
        let _ = writeln!(s, "#define {prefix}{name}_WORDS {}", fields.len());
    }
    let _ = writeln!(s, "\n#endif /* {guard} */");
    s
}

/// `sdk/include/dk/gen/limits.h`: the format limits as C `#define`s, `DK_` plus the generated name (`DK_ARENA_HDR`).
fn limits_h(sdk: &Sdk) -> String {
    let mut s = format!("/* {HEADER} */\n#ifndef DK_GEN_LIMITS_H\n#define DK_GEN_LIMITS_H\n\n");
    for (n, v) in format_limits(sdk) {
        let _ = writeln!(s, "#define DK_{n} {v}");
    }
    // The module record count (`[limits.max] modules`): the debug module sizes its span table with it.
    let _ = writeln!(s, "#define DK_MAX_MODULES {}", sdk.limits.max.modules);
    s.push_str("\n#endif /* DK_GEN_LIMITS_H */\n");
    s
}

/// The C name of a status: `DK_E_` plus the name without its `E_`. The protocol status that repeats a load status name
/// (`E_READ`) gets the suffix `_PROTO`.
fn status_name(sdk: &Sdk, protocol: bool, n: &str) -> String {
    let base = n.strip_prefix("E_").unwrap_or(n);
    if protocol && sdk.load.status.contains_key(n) {
        format!("DK_E_{base}_PROTO")
    } else {
        format!("DK_E_{base}")
    }
}

/// `sdk/include/dk/core/status.h`: the status codes of `[load.status]` and `[protocol.status]` as `DK_E_*`.
fn status_h(sdk: &Sdk) -> String {
    let mut s = format!("/* {HEADER} */\n#ifndef DK_CORE_STATUS_H\n#define DK_CORE_STATUS_H\n");
    for (title, protocol, table) in [
        (
            "Results of loading and of the module calls ([load.status])",
            false,
            &sdk.load.status,
        ),
        (
            "Replies of the upload commands ([protocol.status])",
            true,
            &sdk.protocol.status,
        ),
    ] {
        let _ = writeln!(s, "\n/* {title}. */");
        for (n, st) in by_code(table) {
            let text = st.text.replace("*/", "* /");
            let _ = writeln!(
                s,
                "#define {} ({}) /* {text} */",
                status_name(sdk, protocol, n),
                st.code
            );
        }
    }
    s.push_str("\n#endif /* DK_CORE_STATUS_H */\n");
    s
}

/// The field names that the generated layouts, `dsp/sample/pool.inc` and the runtime's `Strack` rely on.
const POOL_ENTRY_NAMES: [&str; 8] = [
    "ready", "token", "frames", "rate", "channels", "fmt", "base_l", "base_r",
];
const POOL_CTL_NAMES: [&str; 3] = ["closed", "count", "fault"];

fn sample_checked(sdk: &Sdk) -> Result<&SampleToml> {
    let m = &sdk.sample;
    if m.pool_entries == 0 || m.pool_ctl.len() > m.pool_ctl_words as usize {
        return Err(err!(
            "{SOURCE}: [sample] pool_entries is 0 or pool_ctl is longer than pool_ctl_words"
        ));
    }
    for (key, names, want) in [
        ("pool_entry", &m.pool_entry, &POOL_ENTRY_NAMES[..]),
        ("pool_ctl", &m.pool_ctl, &POOL_CTL_NAMES[..]),
    ] {
        let mut sorted: Vec<&str> = names.iter().map(String::as_str).collect();
        sorted.sort_unstable();
        let mut want: Vec<&str> = want.to_vec();
        want.sort_unstable();
        if sorted != want {
            return Err(err!(
                "{SOURCE}: [sample] {key} must name exactly {want:?} (each once, in any order): the layout asserts, pool.inc and the runtime use them"
            ));
        }
    }
    Ok(m)
}

/// `sdk/include/dk/gen/sample.h`: the sample pool numbers as C `#define`s.
fn sample_h(sdk: &Sdk) -> Result<String> {
    let m = sample_checked(sdk)?;
    let mut s = format!("/* {HEADER} */\n#ifndef DK_GEN_SAMPLE_H\n#define DK_GEN_SAMPLE_H\n\n");
    let _ = writeln!(s, "#define DK_SAMPLE_PEAK_BINS {}u", m.peak_bins);
    let _ = writeln!(s, "#define DK_SAMPLE_WINDOW_MAX {}u", m.window_max);
    let _ = writeln!(s, "#define DK_SAMPLE_POOL_ENTRIES {}u", m.pool_entries);
    let _ = writeln!(
        s,
        "#define DK_SAMPLE_POOL_ENTRY_WORDS {}u",
        m.pool_entry.len()
    );
    for (i, f) in m.pool_entry.iter().enumerate() {
        let _ = writeln!(s, "#define DK_SAMPLE_POOL_W_{} {i}u", f.to_uppercase());
    }
    for (i, f) in m.pool_ctl.iter().enumerate() {
        let _ = writeln!(s, "#define DK_SAMPLE_POOL_CTL_{} {i}u", f.to_uppercase());
    }
    let _ = writeln!(s, "#define DK_SAMPLE_POOL_CTL_WORDS {}u", m.pool_ctl_words);
    s.push_str("\n#endif /* DK_GEN_SAMPLE_H */\n");
    Ok(s)
}

/// `sdk/dsp/contract/dk_sample_pool.inc`: the word offsets of `dk_sample_pool_entry` and of the control set, decimal.
fn sample_inc(sdk: &Sdk) -> Result<String> {
    let m = sample_checked(sdk)?;
    let mut s = format!(
        "// {HEADER}\n// The C view is sdk/include/dk/gen/sample.h.\n#ifndef DK_SAMPLE_POOL_LAYOUT_INC\n#define DK_SAMPLE_POOL_LAYOUT_INC\n"
    );
    for (i, f) in m.pool_entry.iter().enumerate() {
        let _ = writeln!(s, "#define DK_SAMPLE_POOL_W_{} {i}", f.to_uppercase());
    }
    let _ = writeln!(s, "#define DK_SAMPLE_POOL_ENTRIES {}", m.pool_entries);
    let _ = writeln!(
        s,
        "#define DK_SAMPLE_POOL_ENTRY_WORDS {}",
        m.pool_entry.len()
    );
    for (i, f) in m.pool_ctl.iter().enumerate() {
        let _ = writeln!(s, "#define DK_SAMPLE_POOL_CTL_{} {i}", f.to_uppercase());
    }
    let _ = writeln!(s, "#define DK_SAMPLE_POOL_CTL_WORDS {}", m.pool_ctl_words);
    s.push_str("#endif\n");
    Ok(s)
}

/// `sdk/dsp/contract/dk_stub.inc`: the slot offsets of the hook stubs, decimal. Part of the service ABI hash (`SVC_ABI_FILES`).
fn stub_inc(sdk: &Sdk) -> Result<String> {
    let d = &sdk.dsp.slots;
    if d.names.len() as u32 > d.words {
        return Err(err!(
            "[dsp.slots]: {} names for {} words",
            d.names.len(),
            d.words
        ));
    }
    let mut s = format!(
        "// {HEADER}\n// The contract between the hook stubs of the image and the dispatch code of a service (docs/plans/runtime-and-services.md, R12-8).\n//\n// A hook site of the image keeps a stub. The stub reads one slot, a word of core/dsp-link's slot block (`_dl_slots`, window 0 words 0 to {} of the link). A slot of 0\n// means that no service owns the site: the stub runs the displaced instruction and the stock path. Any other value is the pc of the service's dispatch entry. The stub\n// then saves the registers it pins in image words, pins M13 = 0 and jumps with `JUMP (M13, I12)`. The entry restores the saved registers first, so the dispatch code\n// sees the registers as the firmware left them at the hook. DK_SLOT_* are byte offsets into `_dl_slots`. Decimal values: the assembler upper-cases macro text.\n#ifndef DK_STUB_INC\n#define DK_STUB_INC\n",
        d.words - 1
    );
    let _ = writeln!(s, "#define DK_SLOTS {}", d.words);
    let _ = writeln!(s, "#define DK_SLOT_BYTES {}", 4 * d.words);
    for (i, n) in d.names.iter().enumerate() {
        let _ = writeln!(s, "#define DK_SLOT_{} {}", n.to_uppercase(), 4 * i);
    }
    s.push_str("#endif\n");
    Ok(s)
}

/// `sdk/include/dk/gen/machine_consts.h`: the numbers of `sdk/include/dk/gen/machine.h`.
fn machine_consts_h(sdk: &Sdk) -> String {
    let m = &sdk.machine;
    c_consts(
        "DK_GEN_MACHINE_CONSTS_H",
        &m.consts,
        &[
            ("dk_status", is_machine_status),
            ("dk_param_kind", is_param_kind),
        ],
        "DK_",
        [("IN", m.voice_in.as_slice()), ("DESC", m.desc.as_slice())],
    )
}

/// `sdk/include/dk/gen/fx_consts.h`: the numbers of `sdk/include/dk/gen/fx.h`.
fn fx_consts_h(sdk: &Sdk) -> String {
    let m = &sdk.fx;
    c_consts(
        "DK_GEN_FX_CONSTS_H",
        &m.consts,
        &[("dk_fx_status", is_fx_status)],
        "DK_FX_",
        [("IN", m.fx_in.as_slice()), ("DESC", m.desc.as_slice())],
    )
}

fn is_machine_status(n: &str) -> bool {
    n == "DK_OK" || n == "DK_DONE"
}

fn is_param_kind(n: &str) -> bool {
    n.starts_with("DK_P_")
}

fn is_fx_status(n: &str) -> bool {
    n == "DK_FX_OK"
}

// ---- the imports and the typed C views -------------------------------------------------------------------

const BASES: [&str; 10] = [
    "u8", "u16", "u32", "i8", "i16", "i32", "bool", "void", "char", "float",
];
/// The import name field of the runtime's table is 32 bytes (as in the .dkm), NUL-terminated.
const IMPORT_NAME_MAX: usize = 31;

/// A type of a signature: `const`, a base, the number of `*`; `td` marks a name of `[handle.callbacks]` (a function type).
#[derive(Clone)]
pub(crate) struct Ty {
    pub(crate) is_const: bool,
    pub(crate) base: String,
    pub(crate) ptr: usize,
    pub(crate) td: bool,
}

pub(crate) struct Sig {
    pub(crate) ret: Ty,
    pub(crate) args: Vec<(Ty, String)>,
}

/// A field of a typed struct view: type, name, doc.
struct CField(Ty, String, String);

/// The typed view of a contract: the two structs and the entry points (name, signature, doc).
struct View {
    input: Vec<CField>,
    desc: Vec<CField>,
    fns: Vec<(String, Sig, String)>,
}

pub(crate) fn is_ident(s: &str) -> bool {
    !s.is_empty()
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !s.starts_with(|c: char| c.is_ascii_digit())
}

/// `u8 *out` -> (`u8 *`, `out`); the name is empty when the text ends in `*` or a space-free type.
fn split_name(s: &str) -> (&str, &str) {
    let s = s.trim();
    let i = s
        .char_indices()
        .rev()
        .find(|(_, c)| !(c.is_ascii_alphanumeric() || *c == '_'))
        .map_or(0, |(i, c)| i + c.len_utf8());
    (s[..i].trim(), &s[i..])
}

fn parse_ty(what: &str, s: &str, types: &BTreeMap<String, String>, extra: &[&str]) -> Result<Ty> {
    let ptr = s.matches('*').count();
    let words: Vec<&str> = s
        .split(|c: char| c == '*' || c.is_whitespace())
        .filter(|w| !w.is_empty())
        .collect();
    let (is_const, base) = match words.as_slice() {
        ["const", b] => (true, *b),
        [b] => (false, *b),
        _ => return Err(err!("{SOURCE}: {what}: bad type {s:?}")),
    };
    let td = types.contains_key(base);
    if !(td || BASES.contains(&base) || extra.contains(&base)) {
        return Err(err!("{SOURCE}: {what}: unknown type {base:?}"));
    }
    Ok(Ty {
        is_const,
        base: base.to_string(),
        ptr,
        td,
    })
}

/// A signature `<ret> [name](<type> <name>, ...)`: the name of the function when there is one.
pub(crate) fn parse_fn(
    what: &str,
    s: &str,
    types: &BTreeMap<String, String>,
    extra: &[&str],
) -> Result<(Option<String>, Sig)> {
    let (Some(open), true) = (s.find('('), s.trim_end().ends_with(')')) else {
        return Err(err!("{SOURCE}: {what}: {s:?} is not a signature"));
    };
    let head = s[..open].trim();
    let inner = s.trim_end();
    let inner = &inner[open + 1..inner.len() - 1];
    let (t, n) = split_name(head);
    let type_word =
        |w: &str| w == "const" || BASES.contains(&w) || types.contains_key(w) || extra.contains(&w);
    let (rt, name) = if !n.is_empty() && !type_word(n) {
        (t, Some(n.to_string()))
    } else {
        (head, None)
    };
    let ret = parse_ty(what, rt, types, extra)?;
    let mut args = Vec::new();
    if !inner.trim().is_empty() {
        for a in inner.split(',') {
            let (t, n) = split_name(a);
            if t.is_empty() || !is_ident(n) {
                return Err(err!(
                    "{SOURCE}: {what}: argument {a:?} needs a type and a name"
                ));
            }
            args.push((parse_ty(what, t, types, extra)?, n.to_string()));
        }
    }
    Ok((name, Sig { ret, args }))
}

fn camel(s: &str) -> String {
    s.split('_')
        .filter(|p| !p.is_empty())
        .map(|p| p[..1].to_uppercase() + &p[1..])
        .collect()
}

fn rust_ty(t: &Ty) -> String {
    let base = match t.base.as_str() {
        "u8" | "char" => "u8".to_string(),
        "void" if t.ptr > 0 => "u8".to_string(),
        "void" => "()".to_string(),
        "bool" => "bool".to_string(),
        "float" => "f32".to_string(),
        b if t.ptr > 0 && b.starts_with("dk_") => "u8".to_string(),
        b if t.td => {
            if t.ptr == 0 {
                return format!("Option<{}>", camel(b));
            }
            camel(b)
        }
        b => b.to_string(),
    };
    let mut s = base;
    for i in 0..t.ptr {
        s = format!(
            "*{} {s}",
            if i == 0 && t.is_const { "const" } else { "mut" }
        );
    }
    s
}

/// A parameter name as Rust text: `fn` is a keyword there.
fn rust_name(n: &str) -> String {
    if n == "fn" {
        "r#fn".to_string()
    } else {
        n.to_string()
    }
}

/// `unsafe extern "C" fn(a: u32) -> i32` (the result is left out for `void`).
pub(crate) fn rust_fn(sig: &Sig) -> String {
    let args: Vec<String> = sig
        .args
        .iter()
        .map(|(t, n)| format!("{}: {}", rust_name(n), rust_ty(t)))
        .collect();
    let ret = if sig.ret.base == "void" && sig.ret.ptr == 0 {
        String::new()
    } else {
        format!(" -> {}", rust_ty(&sig.ret))
    };
    format!("unsafe extern \"C\" fn({}){ret}", args.join(", "))
}

fn c_ty(t: &Ty) -> String {
    let base = match t.base.as_str() {
        "u8" => "uint8_t".to_string(),
        "u16" => "uint16_t".to_string(),
        "u32" => "uint32_t".to_string(),
        "i8" => "int8_t".to_string(),
        "i16" => "int16_t".to_string(),
        "i32" => "int32_t".to_string(),
        "bool" => "_Bool".to_string(),
        b if t.td => format!("dk_{b}"),
        b => b.to_string(),
    };
    let ptr = t.ptr + usize::from(t.td);
    let mut s = String::new();
    if t.is_const {
        s.push_str("const ");
    }
    s.push_str(&base);
    if ptr > 0 {
        s.push(' ');
        s.push_str(&"*".repeat(ptr));
    }
    s
}

/// A C declaration of `name` with type `t` (the `*` binds to the name).
pub(crate) fn c_decl(t: &Ty, name: &str) -> String {
    let s = c_ty(t);
    if s.ends_with('*') {
        format!("{s}{name}")
    } else {
        format!("{s} {name}")
    }
}

pub(crate) fn c_args(sig: &Sig) -> String {
    if sig.args.is_empty() {
        return "void".to_string();
    }
    let a: Vec<String> = sig.args.iter().map(|(t, n)| c_decl(t, n)).collect();
    a.join(", ")
}

/// The `[handle.callbacks]`: (name, signature). Their names end in `_fn`.
fn callback_types(sdk: &Sdk) -> Result<Vec<(&String, Sig)>> {
    let none = BTreeMap::new();
    let handles: Vec<&str> = sdk.handle.types.iter().map(String::as_str).collect();
    let mut v = Vec::new();
    for (n, s) in &sdk.handle.callbacks {
        let what = format!("[handle.callbacks] {n}");
        let (name, sig) = parse_fn(&what, s, &none, &handles)?;
        if name.is_some() || !is_ident(n) || !n.ends_with("_fn") || BASES.contains(&n.as_str()) {
            return Err(err!(
                "{SOURCE}: {what}: bad name (it ends in _fn) or signature"
            ));
        }
        v.push((n, sig));
    }
    Ok(v)
}

/// The imports with their signatures, checked; a test-only import is left out (it is in no generated output but the export list of its service file).
fn imports(sdk: &Sdk) -> Result<Vec<(&Import, Option<Sig>)>> {
    imports_checked(sdk, false)
}

/// The imports with their signatures, checked; `with_test` keeps the test-only ones.
fn imports_checked(sdk: &Sdk, with_test: bool) -> Result<Vec<(&Import, Option<Sig>)>> {
    let mut v = Vec::new();
    let handles: Vec<&str> = sdk.handle.types.iter().map(String::as_str).collect();
    callback_types(sdk)?;
    let types: BTreeMap<String, String> = sdk.handle.callbacks.clone();
    for h in &sdk.handle.types {
        if !is_ident(h) || !h.starts_with("dk_") || BASES.contains(&h.as_str()) {
            return Err(err!("{SOURCE}: [handle] types: {h:?} is not a dk_ name"));
        }
    }
    for (i, im) in sdk.import.iter().enumerate() {
        let what = format!("[[import]] {}", im.name);
        if !is_ident(&im.name)
            || im.name.len() > IMPORT_NAME_MAX
            || sdk.import[..i].iter().any(|o| o.name == im.name)
        {
            return Err(err!(
                "{SOURCE}: {what}: bad name, over {IMPORT_NAME_MAX} bytes, or twice"
            ));
        }
        if im.doc.is_empty() || im.doc.contains("*/") {
            return Err(err!("{SOURCE}: {what}: needs a doc without a comment end"));
        }
        if !matches!(im.kind.as_deref(), None | Some("helper")) {
            return Err(err!("{SOURCE}: {what}: kind is helper"));
        }
        let sig = match &im.sig {
            Some(s) => {
                let (name, sig) = parse_fn(&what, s, &types, &handles)?;
                if name.is_some() {
                    return Err(err!("{SOURCE}: {what}: a signature has no function name"));
                }
                Some(sig)
            }
            None if im.kind.as_deref() == Some("helper") => None,
            None => return Err(err!("{SOURCE}: {what}: needs a sig")),
        };
        if let Some(a) = &im.absent {
            let Some(sig) = &sig else {
                return Err(err!("{SOURCE}: {what}: absent needs a sig"));
            };
            if im.requires.is_none() {
                return Err(err!("{SOURCE}: {what}: absent needs requires"));
            }
            let is_void = sig.ret.base == "void" && sig.ret.ptr == 0;
            let ok = if is_void {
                a == "void"
            } else if a == "missing" {
                sig.ret.base == "i32" && sig.ret.ptr == 0
            } else {
                a.parse::<i32>().is_ok()
            };
            if !ok {
                return Err(err!(
                    "{SOURCE}: {what}: absent {a:?} does not fit the return type (\"void\" for void, \"missing\" for i32, else a number)"
                ));
            }
        }
        match (&im.service, &im.since, &im.context) {
            (None, None, None) if im.kind.as_deref() == Some("helper") => {}
            (Some(svc), Some(since), Some(ctx)) => {
                if !sdk.handle.services.contains(svc) && !sdk.service.iter().any(|d| d.name == *svc)
                {
                    return Err(err!("{SOURCE}: {what}: unknown service {svc:?}"));
                }
                if !im.test && sdk.service.iter().any(|d| d.test && d.name == *svc) {
                    return Err(err!(
                        "{SOURCE}: {what}: {svc:?} is a test-only service, so its imports are `test = true`"
                    ));
                }
                if !sdk.handle.contexts.contains(ctx) {
                    return Err(err!("{SOURCE}: {what}: unknown context {ctx:?}"));
                }
                let v = parse_runtime(since)
                    .map_err(|e| err!("{SOURCE}: {what}: since {since:?}: {e}"))?;
                if v == 0 || v > pack_runtime(runtime_parts(sdk)?) {
                    return Err(err!(
                        "{SOURCE}: {what}: since {since:?} is not in 0.0.1 ..= [runtime] version"
                    ));
                }
                if sig.is_none() {
                    return Err(err!("{SOURCE}: {what}: a service import needs a sig"));
                }
            }
            _ => {
                return Err(err!(
                    "{SOURCE}: {what}: service, since and context are set together"
                ));
            }
        }
        if let Some(w) = &im.wrapper {
            if !im.provided || !is_ident(w) {
                return Err(err!(
                    "{SOURCE}: {what}: `wrapper` names a module of the service's dks/src and goes with `provided = true`"
                ));
            }
        } else if im.provided {
            if let Some((t, n)) = sig
                .iter()
                .flat_map(|sig| sig.args.iter())
                .find(|(t, _)| t.td)
            {
                return Err(err!(
                    "{SOURCE}: {what}: a pure wrapper cannot take the callback `{}` (argument `{n}`): write the function by hand and name its module in `wrapper`",
                    t.base
                ));
            }
        }
        if im.internal && (!im.provided || im.wrapper.is_none()) {
            return Err(err!(
                "{SOURCE}: {what}: `internal` goes with `provided = true` and a `wrapper`"
            ));
        }
        if with_test || !(im.test || im.internal) {
            v.push((im, sig));
        }
    }
    Ok(v)
}

/// The services provided by a `.dks` (the `[[service]]` rows) in the `sdk/sdk.toml` this crate was built with.
pub fn provider_services() -> std::collections::BTreeSet<String> {
    sdk_embedded().service.into_iter().map(|d| d.name).collect()
}

/// Whether a name's identity belongs to the runtime or the SDK, including a collision with an SDK service.
pub fn reserved_service(name: &str) -> bool {
    use dkneeds::keys::name_hash;
    let sdk = sdk_embedded();
    let hash = name_hash(name);
    ["runtime", crate::portfile::PORT_SERVICE]
        .into_iter()
        .chain(sdk.handle.services.iter().map(String::as_str))
        .chain(sdk.service.iter().map(|d| d.name.as_str()))
        .any(|n| name_hash(n) == hash)
}

/// Whether an import's identity belongs to the SDK, including compiler helpers.
pub fn reserved_service_import(name: &str) -> bool {
    let hash = dkneeds::keys::name_hash(name);
    sdk_embedded()
        .import
        .iter()
        .any(|i| dkneeds::keys::name_hash(&i.name) == hash)
        || hash == dkneeds::keys::name_hash(dkrt_sdk::RESIDENT_QUERY_ENTRY)
        || name.starts_with("dkc_")
        || name.starts_with("dk_service_")
        || name.starts_with("dkrt_")
        || matches!(name, "dk_module" | "dk_svc_abi")
        || crate::fwnames::parse_import(name).is_some()
}

/// The functions the file of `service` exports: its `provided` imports (test-only ones too), in `sdk/sdk.toml` order.
pub fn provided_exports(service: &str) -> Vec<String> {
    sdk_embedded()
        .import
        .iter()
        .filter(|i| i.provided && i.service.as_deref() == Some(service))
        .map(|i| i.name.clone())
        .collect()
}

/// What the packer needs of a service import (`[[import]]` with `service`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportInfo {
    pub service: String,
    /// The import has a stub for an absent provider (`absent`): a module may load without it.
    pub optional: bool,
    /// The runtime version that added it, packed major << 16 | minor << 8 | patch.
    pub since: u32,
    pub context: String,
}

/// `service`, `since` and `context` of every import that has them (`[[import]]` with `service`) in the `sdk/sdk.toml` this crate was built with, by name.
/// A compiler helper (`memcpy`, ...) has none and is not in the map.
pub fn import_infos() -> BTreeMap<String, ImportInfo> {
    sdk_embedded()
        .import
        .iter()
        .filter_map(|i| match (&i.service, &i.since, &i.context) {
            (Some(s), Some(since), Some(c)) => Some((
                i.name.clone(),
                ImportInfo {
                    service: s.clone(),
                    optional: i.absent.is_some(),
                    since: parse_runtime(since).expect("parse checked since"),
                    context: c.clone(),
                },
            )),
            _ => None,
        })
        .collect()
}

fn sdk_embedded() -> Sdk {
    parse(include_str!("../../../sdk/sdk.toml")).expect("sdk/sdk.toml parses")
}

fn c_field(what: &str, entry: &str) -> Result<CField> {
    let (decl, doc) = entry.split_once(" // ").unwrap_or((entry, ""));
    let (t, n) = split_name(decl);
    if t.is_empty() || !is_ident(n) {
        return Err(err!("{SOURCE}: {what}: {entry:?} needs a type and a name"));
    }
    let ty = parse_ty(what, t, &BTreeMap::new(), &[])?;
    if !(ty.ptr > 0 || ["u32", "i32", "float"].contains(&ty.base.as_str())) {
        return Err(err!("{SOURCE}: {what}: {n} is not 4 bytes"));
    }
    Ok(CField(ty, n.to_string(), doc.to_string()))
}

/// A typed view `[machine.c]` / `[fx.c]`: the field names must equal the contract's name lists in order.
fn c_view(
    what: &str,
    c: &CView,
    input_names: &[String],
    desc_names: &[String],
    extra: &[&str],
) -> Result<View> {
    let fields = |kind: &str, list: &[String], names: &[String]| -> Result<Vec<CField>> {
        let what = format!("{what} {kind}");
        let v = list
            .iter()
            .map(|e| c_field(&what, e))
            .collect::<Result<Vec<_>>>()?;
        let got: Vec<&str> = v.iter().map(|f| f.1.as_str()).collect();
        let want: Vec<&str> = names.iter().map(String::as_str).collect();
        if got != want {
            return Err(err!(
                "{SOURCE}: {what}: the names {got:?} are not the name list {want:?}"
            ));
        }
        Ok(v)
    };
    let input = fields("input", &c.input, input_names)?;
    let desc = fields("desc", &c.desc, desc_names)?;
    let mut fns = Vec::new();
    for e in &c.fns {
        let (decl, doc) = e.split_once(" // ").unwrap_or((e, ""));
        let (name, sig) = parse_fn(&format!("{what} fns"), decl, &BTreeMap::new(), extra)?;
        let name = name.ok_or_else(|| err!("{SOURCE}: {what} fns: {e:?} needs a function name"))?;
        fns.push((name, sig, doc.to_string()));
    }
    Ok(View { input, desc, fns })
}

fn machine_view(sdk: &Sdk) -> Result<View> {
    let m = &sdk.machine;
    c_view("[machine.c]", &m.c, &m.voice_in, &m.desc, &["dk_voice_in"])
}

fn fx_view(sdk: &Sdk) -> Result<View> {
    let m = &sdk.fx;
    c_view("[fx.c]", &m.c, &m.fx_in, &m.desc, &["dk_fx_in"])
}

/// Everything that `render` reads from the tables of this part, checked once at the parse.
fn check_views(sdk: &Sdk) -> Result<()> {
    imports(sdk)?;
    machine_view(sdk)?;
    fx_view(sdk)?;
    Ok(())
}

/// The `pub mod api` of `gen_sdk.rs`: the callback types of the imports, the import names and their function types.
fn rust_api(sdk: &Sdk) -> Result<String> {
    let mut s = String::from(
        "/// The imports of a module (`[[import]]`) and the callback types they take (`[handle.callbacks]`).\npub mod api {\n",
    );
    for (n, sig) in callback_types(sdk)? {
        let _ = writeln!(
            s,
            "    /// The callback type `{n}` of `[handle.callbacks]`."
        );
        let _ = writeln!(s, "    pub type {} = {};\n", camel(n), rust_fn(&sig));
    }
    let imps = imports(sdk)?;
    s.push_str("    /// The names a module may import, in the order of the runtime's table (`[[import]]`).\n");
    let _ = writeln!(s, "    pub const IMPORT_NAMES: [&str; {}] = [", imps.len());
    for (im, _) in &imps {
        let _ = writeln!(s, "        {:?},", im.name);
    }
    s.push_str("    ];\n");
    let own: Vec<_> = imps
        .iter()
        .filter(|(im, _)| im.requires.is_none() && !im.provided)
        .collect();
    s.push_str("\n    /// The names the runtime's own table holds (`IMPORTS`), in order: the imports without `requires`, and not provided by a service file.\n");
    let _ = writeln!(s, "    pub const BUILTIN_NAMES: [&str; {}] = [", own.len());
    for (im, _) in &own {
        let _ = writeln!(s, "        {:?},", im.name);
    }
    s.push_str("    ];\n");
    let prov: Vec<_> = imps.iter().filter(|(im, _)| im.provided).collect();
    s.push_str("\n    /// The imports a service file provides (`provided = true`): (service, import name), in order.\n");
    let _ = writeln!(
        s,
        "    pub const PROVIDED: [(&str, &str); {}] = [",
        prov.len()
    );
    for (im, _) in &prov {
        let _ = writeln!(
            s,
            "        ({:?}, {:?}),",
            im.service.as_deref().unwrap_or(""),
            im.name
        );
    }
    s.push_str("    ];\n");
    for (im, sig) in &imps {
        let (None, Some(sig)) = (&im.kind, sig) else {
            continue;
        };
        let _ = writeln!(s, "\n    /// `{}`: {}", im.name, im.doc);
        let _ = writeln!(s, "    pub type {}Fn = {};", camel(&im.name), rust_fn(sig));
    }
    s.push_str("}\n");
    let missing = sdk
        .load
        .status
        .get("E_MISSING")
        .map(|m| m.code)
        .ok_or_else(|| err!("{SOURCE}: [load.status] has no E_MISSING"))?;
    s.push_str(&rust_optional(&imps, missing));
    Ok(s)
}

/// The crate function a pure wrapper calls: the import name without `dk_` and a leading `module_ctx_`.
fn build_fn(name: &str) -> &str {
    let n = name.strip_prefix("dk_").unwrap_or(name);
    n.strip_prefix("module_ctx_").unwrap_or(n)
}

/// `services/<service>/dks/src/gen_exports.rs`: for each `provided` import of the service, in `sdk.toml` order, the pure `extern "C"` wrapper
/// (or a reference to the hand-written function of `wrapper`), a type check against `api`, and `exports()` for `service!`.
fn gen_exports_rs(service: &str, imps: &[(&Import, Option<Sig>)]) -> String {
    let mine: Vec<_> = imps
        .iter()
        .filter(|(im, _)| im.provided && im.service.as_deref() == Some(service))
        .collect();
    let pure = mine.iter().any(|(im, _)| im.wrapper.is_none());
    let mut s = format!(
        "// {HEADER}\n\n//! The exports of the `{service}` service file: the builder calls that are thin wrappers over `dkrt_svc_{service}::build` and the list `service!` declares\n//! (`exports = gen_exports::exports()`). A function that is not a thin wrapper is written by hand in the module `wrapper` of its `[[import]]`.\n\nuse dkrt_sdk::api;\n"
    );
    if pure {
        let _ = writeln!(
            s,
            "use dkrt_svc_{service}::build;\nuse dkrt_svc_rt::ImportCore;"
        );
    }
    for (im, sig) in &mine {
        let Some(sig) = sig else { continue };
        if im.wrapper.is_some() {
            continue;
        }
        let args: Vec<String> = sig
            .args
            .iter()
            .map(|(t, n)| format!("{}: {}", rust_name(n), rust_ty(t)))
            .collect();
        let call: Vec<String> = sig.args.iter().map(|(_, n)| rust_name(n)).collect();
        let ret = if sig.ret.base == "void" && sig.ret.ptr == 0 {
            String::new()
        } else {
            format!(" -> {}", rust_ty(&sig.ret))
        };
        let _ = write!(
            s,
            "\n#[cfg_attr(target_arch = \"m68k\", no_mangle)]\npub unsafe extern \"C\" fn {}({}){ret} {{\n    build::{}(&ImportCore, {})\n}}\n",
            im.name,
            args.join(", "),
            build_fn(&im.name),
            call.join(", ")
        );
    }
    let path = |im: &Import| match &im.wrapper {
        Some(w) => format!("crate::{w}::{}", im.name),
        None => im.name.clone(),
    };
    s.push_str("\n// the entries have the types sdk/sdk.toml gives the imports\n");
    for (im, _) in mine.iter().filter(|(im, _)| !im.internal) {
        let _ = writeln!(s, "const _: api::{}Fn = {};", camel(&im.name), path(im));
    }
    let _ = writeln!(
        s,
        "\n/// The entries `service!` declares, by name hash, in the order of `sdk/sdk.toml`.\npub fn exports() -> [(u32, *const u8); {}] {{\n    [",
        mine.len()
    );
    for (im, _) in &mine {
        let _ = writeln!(
            s,
            "        (dkrt_svc_rt::name_hash({:?}), {} as *const u8),",
            im.name,
            path(im)
        );
    }
    s.push_str("    ]\n}\n");
    s
}

/// The `gen_exports.rs` of every service with a `dks/` folder under `root` and `provided` imports, by path. A service file with provided imports and no `dks/` folder is no file yet: it has none.
/// Its list is `provided_exports`, test-only imports included: the header EXPORTS and `exports()` of a file are equal.
fn gen_exports(sdk: &Sdk, root: &std::path::Path) -> Result<Vec<(String, String)>> {
    let imps = imports_checked(sdk, true)?;
    let mut out = vec![];
    for d in sdk.service.iter() {
        let has = imps
            .iter()
            .any(|(im, _)| im.provided && im.service.as_deref() == Some(d.name.as_str()));
        let dks = format!("services/{}/dks", d.name);
        if has && root.join(&dks).is_dir() {
            out.push((
                format!("{dks}/src/gen_exports.rs"),
                gen_exports_rs(&d.name, &imps),
            ));
        }
    }
    Ok(out)
}

/// The imports that another module provides (`requires`), for the runtime crate, as two macros and one constant. `optional_links!` is for the resident core: it
/// declares each import as an external function (patchkit links an `[object] optional` symbol to 0 when its module is not in the image) and `ADDRESSES`, the address of each
/// in the order of `optional_imports!`'s table (null in a host test, which links no other module). `optional_imports!` is for the system package, which links to nothing by
/// symbol: the stub of each import that has `absent`, and `optional::table(addresses)`: per import its name, the address the module gave (0 when absent; the resident core's
/// row of the resident table), the address of the stub (0 when it has none) and the module that provides it. Both are macros because the undefined symbols must belong to
/// the resident object, not to this crate. `OPTIONAL_COUNT` is the length of the list.
fn rust_optional(imps: &[(&Import, Option<Sig>)], missing: i32) -> String {
    let opt: Vec<_> = imps
        .iter()
        .filter(|(im, _)| im.requires.is_some())
        .collect();
    let decl = |sig: &Sig, keep: bool| -> String {
        sig.args
            .iter()
            .enumerate()
            .map(|(i, (t, n))| {
                if keep {
                    format!("{}: {}", rust_name(n), rust_ty(t))
                } else {
                    format!("_a{i}: {}", rust_ty(t))
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let ret = |sig: &Sig| -> String {
        if sig.ret.base == "void" && sig.ret.ptr == 0 {
            String::new()
        } else {
            format!(" -> {}", rust_ty(&sig.ret))
        }
    };
    let mut s = format!(
        "\n/// How many imports another module provides (`[[import]] requires`): the length of the resident table's `optional` row.\npub const OPTIONAL_COUNT: usize = {};\n",
        opt.len()
    );
    s.push_str(
        "\n/// The resident core's side of the imports that another module provides: the external functions and the address of each (null in a host test). Expand it once in the\n/// runtime's object; its symbols must be in the `optional` list of the runtime's module.toml.\n#[macro_export]\nmacro_rules! optional_links {\n    () => {\n        #[allow(dead_code, trivial_numeric_casts)]\n        pub mod optional_link {\n            #[allow(unused_imports)]\n            use $crate::api::*;\n            extern \"C\" {\n",
    );
    for (im, sig) in &opt {
        let sig = sig.as_ref().expect("a requires import has a sig");
        let _ = writeln!(
            s,
            "                pub fn {}({}){};",
            im.name,
            decl(sig, true),
            ret(sig)
        );
    }
    let _ = writeln!(
        s,
        "            }}\n\n            /// The address of each import, in the order of the package's `optional::table`: 0 when the module is not in the image.\n            pub const ADDRESSES: [*const (); {}] = [",
        opt.len()
    );
    for (im, _) in &opt {
        let _ = writeln!(
            s,
            "                if cfg!(test) {{ core::ptr::null() }} else {{ {} as *const () }},",
            im.name
        );
    }
    s.push_str("            ];\n        }\n    };\n}\n");
    s.push_str(
        "\n/// The package's side: the stubs for an absent module and the table of the imports. The addresses come from the resident table (`optional_links!`).\n#[macro_export]\nmacro_rules! optional_imports {\n    () => {\n        #[allow(dead_code, trivial_numeric_casts)]\n        pub mod optional {\n            /// What an absent module's import calls: the failure value of the API.\n            pub mod absent {\n                #[allow(unused_imports)]\n                use $crate::api::*;\n",
    );
    for (im, sig) in &opt {
        let (Some(a), Some(sig)) = (&im.absent, sig) else {
            continue;
        };
        let body = if a == "void" {
            String::new()
        } else if a == "missing"
            && im
                .service
                .as_ref()
                .is_some_and(|service| im.name == format!("dk_{}_open", service))
        {
            format!(
                " crate::loader::stub_missing({:?}); {missing} as _",
                im.requires.as_deref().unwrap_or("")
            )
        } else if a == "missing" {
            format!(" {missing} as _")
        } else {
            format!(" {a} as _")
        };
        let _ = writeln!(
            s,
            "                pub unsafe extern \"C\" fn {}({}){} {{{body} }}",
            im.name,
            decl(sig, false),
            ret(sig)
        );
    }
    s.push_str("            }\n\n");
    let _ = writeln!(
        s,
        "            /// (name, address from the module or 0, address of the stub or 0, the module that provides it); `addresses` is the resident table's row.\n            pub fn table(addresses: &[*const (); {}]) -> [(&'static str, usize, usize, &'static str); {}] {{\n                [",
        opt.len(),
        opt.len()
    );
    for (i, (im, _)) in opt.iter().enumerate() {
        let stub = if im.absent.is_some() {
            format!("absent::{} as usize", im.name)
        } else {
            "0".to_string()
        };
        let _ = writeln!(
            s,
            "                    ({:?}, addresses[{i}] as usize, {stub}, {:?}),",
            im.name,
            im.requires.as_deref().unwrap_or("")
        );
    }
    s.push_str("                ]\n            }\n        }\n    };\n}\n");
    s
}

/// `sdk/include/dk/gen/imports.h`: the prototypes of the service imports (`[[import]]` with `service`; the ones with `kind = "helper"` keep
/// the prototype of their hand-written header), grouped by service, with the context and the runtime version in the comment.
fn imports_h(sdk: &Sdk) -> Result<String> {
    let imps = imports(sdk)?;
    let mut s = format!(
        "/* {HEADER} */\n/* sdk/include/dk/gen/imports.h -- the service imports of a module (docs/plans/sdk.md section 5.1): one prototype per [[import]] with `service`.\n   Each comment gives the context the call may run in and the runtime version that added it; `patchkit pack` takes the runtime version a module needs from the newest. */\n#ifndef DK_GEN_IMPORTS_H\n#define DK_GEN_IMPORTS_H\n\n#include <stdint.h>\n\n/* Opaque handles ([handle] types): the runtime or the provider module gives one out in `init`. */\n"
    );
    for h in &sdk.handle.types {
        let _ = writeln!(s, "typedef struct {h} {h};");
    }
    s.push_str("\n/* Callback types ([handle.callbacks]): `arg` is the user-data pointer the module gave with the callback. */\n");
    for (n, sig) in callback_types(sdk)? {
        let _ = writeln!(
            s,
            "typedef {};",
            c_decl(&sig.ret, &format!("dk_{n}({})", c_args(&sig)))
        );
    }
    for svc in &sdk.handle.services {
        let own: Vec<_> = imps
            .iter()
            .filter(|(im, sig)| {
                im.service.as_deref() == Some(svc.as_str()) && im.kind.is_none() && sig.is_some()
            })
            .collect();
        if own.is_empty() {
            continue;
        }
        let _ = writeln!(s, "\n/* ---- service {svc} ---- */");
        for (im, sig) in own {
            let sig = sig.as_ref().expect("a service import has a sig");
            let need = match (&im.requires, im.absent.as_deref()) {
                (Some(r), Some(a)) => {
                    let what = match a {
                        "void" => "does nothing".to_string(),
                        "missing" => "returns DK_E_MISSING".to_string(),
                        n => format!("returns {n}"),
                    };
                    format!(" Needs {r}: without it the import binds to a stub that {what}.")
                }
                (Some(r), None) => format!(" Needs {r}: the import is not found without it."),
                _ => String::new(),
            };
            let _ = writeln!(
                s,
                "\n/* {} Context: {}. Since runtime {}.{need} */",
                im.doc,
                im.context.as_deref().unwrap_or_default(),
                im.since.as_deref().unwrap_or_default()
            );
            let _ = writeln!(
                s,
                "{};",
                c_decl(&sig.ret, &format!("{}({})", im.name, c_args(sig)))
            );
        }
    }
    s.push_str("\n#endif /* DK_GEN_IMPORTS_H */\n");
    Ok(s)
}

/// A struct of a typed view as C text.
fn c_struct(s: &mut String, name: &str, comment: &str, fields: &[CField]) {
    let _ = writeln!(s, "/* {comment} */\ntypedef struct {name} {{");
    for CField(t, n, doc) in fields {
        let d = format!("    {};", c_decl(t, n));
        let _ = writeln!(s, "{d:<39} /* {doc} */");
    }
    let _ = writeln!(s, "}} {name};\n");
}

/// A typed C view header: `purpose` line, the include of the consts header, the two structs, the entry points.
fn view_h(
    guard: &str,
    file: &str,
    purpose: &str,
    consts_h: &str,
    structs: [(&str, &str, &[CField]); 2],
    fns: &[(String, Sig, String)],
    c: &CView,
    regs: &str,
) -> String {
    let mut s = format!("/* {HEADER} */\n/* sdk/include/dk/gen/{file} -- {purpose} */\n");
    if let Some(t) = &c.intro {
        let _ = writeln!(s, "/* {} */", t.trim());
    }
    let _ = write!(
        s,
        "#ifndef {guard}\n#define {guard}\n\n#include <stdint.h>\n#include <dk/gen/{consts_h}>\n\n"
    );
    for (i, (name, comment, fields)) in structs.into_iter().enumerate() {
        let comment = match (&c.desc_doc, i) {
            (Some(d), 1) => d.trim(),
            _ => comment,
        };
        c_struct(&mut s, name, comment, fields);
    }
    let rules = match &c.rules {
        Some(t) => format!("{}\n{regs}", t.trim()),
        None => regs.trim_start().to_string(),
    };
    let _ = writeln!(s, "/* {rules} */\n");
    for (name, sig, doc) in fns {
        let _ = writeln!(s, "/* {doc} */");
        let _ = writeln!(
            s,
            "{};\n",
            c_decl(&sig.ret, &format!("{name}({})", c_args(sig)))
        );
    }
    let _ = writeln!(s, "#endif /* {guard} */");
    s
}

/// `sdk/include/dk/gen/machine.h`: the structs and the entry points of the machine contract.
fn machine_h(sdk: &Sdk) -> Result<String> {
    let v = machine_view(sdk)?;
    Ok(view_h(
        "DK_GEN_MACHINE_H",
        "machine.h",
        "the machine contract, version DK_MACHINE_V1 (docs/design/module-sdk.md 4.1): structs and SHARC+ entry points.",
        "machine_consts.h",
        [
            ("dk_voice_in", "per call, built by the adapter", &v.input),
            (
                "dk_machine_desc",
                "one per module in read-only data, found by the manifest's symbol",
                &v.desc,
            ),
        ],
        &v.fns,
        &sdk.machine.c,
        &register_comment(sdk),
    ))
}

/// `sdk/include/dk/gen/fx.h`: the structs and the entry point of the FX contract.
fn fx_h(sdk: &Sdk) -> Result<String> {
    let v = fx_view(sdk)?;
    Ok(view_h(
        "DK_GEN_FX_H",
        "fx.h",
        "the FX contract, version DK_FX_V1 (docs/design/module-sdk.md 4.2): structs and the SHARC+ entry point.",
        "fx_consts.h",
        [
            ("dk_fx_in", "per call, built by the adapter", &v.input),
            ("dk_fx_desc", "one per module in read-only data", &v.desc),
        ],
        &v.fns,
        &sdk.fx.c,
        &register_comment(sdk),
    ))
}

/// One name, range (`R0-R15`) or group (`MR`) of `[dsp.registers]` as register names.
fn expand_register(spec: &str) -> std::result::Result<Vec<String>, String> {
    if let Some((_, names)) = REG_GROUPS.iter().find(|(g, _)| *g == spec) {
        return Ok(names.iter().map(|n| n.to_string()).collect());
    }
    let Some((lo, hi)) = spec.split_once('-') else {
        return Ok(vec![spec.to_string()]);
    };
    let at = lo.trim_end_matches(|c: char| c.is_ascii_digit()).len();
    let (prefix, from, to) = (
        &lo[..at],
        lo[at..].parse::<u32>(),
        hi.strip_prefix(&lo[..at]).unwrap_or(hi).parse::<u32>(),
    );
    match (from, to) {
        (Ok(a), Ok(b)) if !prefix.is_empty() && a <= b => {
            Ok((a..=b).map(|n| format!("{prefix}{n}")).collect())
        }
        _ => Err(format!("bad register range {spec:?}")),
    }
}

/// The register names of a list of `[dsp.registers]` entries, in order. The one expansion of ranges and groups: every name must be one
/// that `dksharc::defuse::reg_name` prints, and none may appear twice.
fn expand_registers(what: &str, specs: &[String]) -> Result<Vec<String>> {
    let known: std::collections::BTreeSet<String> = (0..dksharc::defuse_table::NUREG
        + dksharc::defuse_table::SPECIAL_NAMES.len())
        .map(|c| dksharc::defuse::reg_name(c as u8))
        .collect();
    let mut out: Vec<String> = vec![];
    for spec in specs {
        let names =
            expand_register(spec).map_err(|e| err!("{SOURCE}: [dsp.registers] {what}: {e}"))?;
        for n in names {
            if !known.contains(&n) {
                return Err(err!(
                    "{SOURCE}: [dsp.registers] {what}: {n} is not a register name of dksharc"
                ));
            }
            if out.contains(&n) {
                return Err(err!("{SOURCE}: [dsp.registers] {what}: {n} twice"));
            }
            out.push(n);
        }
    }
    Ok(out)
}

/// `[dsp.registers]` checked once at the parse: known names, no register in two classes, the entry address register in `clobber` and the
/// return address register in no class (it is keep by the entry convention).
fn registers_checked(sdk: &Sdk) -> Result<()> {
    let r = &sdk.dsp.registers;
    let mut seen: Vec<(&str, Vec<String>)> = vec![];
    for (name, _, specs) in r.classes() {
        let names = expand_registers(name, specs)?;
        for (other, o) in &seen {
            if let Some(n) = names.iter().find(|n| o.contains(n)) {
                return Err(err!(
                    "{SOURCE}: [dsp.registers] {n} is in {other} and in {name}"
                ));
            }
        }
        seen.push((name, names));
    }
    let entry = expand_registers("entry", std::slice::from_ref(&r.entry.entry))?;
    let ret = expand_registers("entry", std::slice::from_ref(&r.entry.ret))?;
    if let Some(n) = entry
        .iter()
        .find(|n| !seen.iter().any(|(c, v)| *c == "clobber" && v.contains(n)))
    {
        return Err(err!(
            "{SOURCE}: [dsp.registers] {n} is the entry address register and not in clobber"
        ));
    }
    if let Some(n) = ret.iter().find(|n| seen.iter().any(|(_, v)| v.contains(n))) {
        return Err(err!(
            "{SOURCE}: [dsp.registers] {n} is the return address register and in a class"
        ));
    }
    Ok(())
}

/// The register rules as lines of the block comment of the generated C views, one line per class.
fn register_comment(sdk: &Sdk) -> String {
    let r = &sdk.dsp.registers;
    let mut s = String::from("   Registers (the table is sdk/dsp/REGISTERS.md):");
    for (name, rule, specs) in r.classes() {
        let _ = write!(s, "\n   {name} ({rule}): {}", specs.join(", "));
    }
    let _ = write!(
        s,
        "\n   entry: {} is the entry address (it may be overwritten), {} the return address (keep).",
        r.entry.entry, r.entry.ret
    );
    s
}

/// `packages/dksharc/src/rules_table.rs`: the classes as expanded register names.
fn rules_rs(sdk: &Sdk) -> Result<String> {
    let r = &sdk.dsp.registers;
    let mut s = String::from(
        "//! Generated by `patchkit gen` from sdk/sdk.toml ([dsp.registers]). Do not edit.\n//! The register classes of the DSP contract (sdk/dsp/REGISTERS.md) as the names `defuse::reg_name` prints.\n",
    );
    for (name, rule, specs) in r.classes() {
        let list = expand_registers(name, specs)?
            .iter()
            .map(|n| format!("{n:?}"))
            .collect::<Vec<_>>()
            .join(", ");
        let _ = write!(
            s,
            "\n/// {name}: {rule}.\npub const {}: &[&str] = &[{list}];\n",
            name.to_uppercase()
        );
    }
    let _ = write!(
        s,
        "\n/// The register that holds the entry address (it is in clobber).\npub const ENTRY: &str = {:?};\n\n/// The register that holds the return address (it is keep).\npub const RETURN: &str = {:?};\n",
        r.entry.entry, r.entry.ret
    );
    Ok(s)
}

/// `sdk/dsp/REGISTERS.md`: the table of the register contract.
fn registers_md(sdk: &Sdk) -> String {
    let r = &sdk.dsp.registers;
    let mut s = format!(
        "<!-- {HEADER} -->\n\n# DSP register contract\n\n\
         The one register contract for module DSP code, on both devices. The table is `[dsp.registers]` in `sdk/sdk.toml`.\n\
         `patchkit gen` writes this file, the rule comments of `sdk/include/dk/gen/machine.h` and `fx.h`, and `packages/dksharc/src/rules_table.rs`.\n\
         The check in `dksharc::rules` runs in `patchkit build` for module code. It only warns for now.\n\n\
         | Class | Registers | Rule |\n| --- | --- | --- |\n"
    );
    for (name, rule, specs) in r.classes() {
        let _ = writeln!(s, "| {name} | `{}` | {rule} |", specs.join(", "));
    }
    let _ = write!(
        s,
        "\n## Entry\n\nThe adapter enters a module function with `{e}` = the entry address and `{t}` = the return address, and the module returns with `JUMP (M13, {t})`. `{e}` may be overwritten (both adapters restore it); `{t}` is treated as keep.\n\n\
         ## Why never_write\n\nThe stock interrupt code reads {list} at any instruction. A save before the write and a restore after it do not help: an interrupt between the two reads the changed value. So a module does not write these registers at all.\n\n\
         ## Names\n\nA range such as `R0-R15` stands for the registers one by one. A group stands for the registers that `dksharc` names separately: `MR` is MRF, MRB, MSF and MSB; `ASTAT` is ASTATX and ASTATY; `STKY` is STKYX and STKYY; `LCNTR` is LCNTR, CURLCNTR and LADDR (the loop registers).\n",
        e = r.entry.entry,
        t = r.entry.ret,
        list = r.never_write.join(", ")
    );
    s
}

/// `sdk/include/dk/gen/log_kinds.h`: the log kinds as `DK_LOG_<NAME>` numbers for `dk_log_event`.
fn log_kinds_h(sdk: &Sdk) -> String {
    let mut s = format!(
        "/* {HEADER} */\n/* sdk/include/dk/gen/log_kinds.h -- the kinds of the runtime's log events (`[[log.kind]]`), for dk_log_event(kind, flags, args). */\n#ifndef DK_GEN_LOG_KINDS_H\n#define DK_GEN_LOG_KINDS_H\n\n"
    );
    let _ = writeln!(
        s,
        "/* flags bit 4 of dk_log_event: the event is kept in the small ring (the log's `f_keep`). */\n#define DK_LOG_F_KEEP {}\n",
        sdk.log.f_keep
    );
    for k in &sdk.log.kind {
        let _ = writeln!(s, "#define DK_LOG_{} {}", k.name, k.id);
    }
    s.push_str("\n#endif /* DK_GEN_LOG_KINDS_H */\n");
    s
}

/// `sdk/include/dk/gen/records.h`: the record kinds (`[records.kinds]`) for `dk_record_add`.
fn records_h(sdk: &Sdk) -> String {
    let mut s = format!(
        "/* {HEADER} */\n/* sdk/include/dk/gen/records.h -- the record kinds of the `register` section; a module passes a generic one to dk_record_add. */\n#ifndef DK_GEN_RECORDS_H\n#define DK_GEN_RECORDS_H\n\n"
    );
    let mut kinds: Vec<_> = sdk.records.kinds.iter().collect();
    kinds.sort_by_key(|(_, k)| k.id);
    for (n, k) in kinds {
        let _ = writeln!(
            s,
            "#define DK_RECORD_KIND_{n} {}{}",
            k.id,
            if k.generic {
                ""
            } else {
                " /* not generic: a builder writes it */"
            }
        );
        let _ = writeln!(
            s,
            "#define DK_RECORD_LEN_{n} {} /* with the 8-byte record header */",
            k.len
        );
    }
    s.push_str("\n#endif /* DK_GEN_RECORDS_H */\n");
    s
}

/// `sdk/include/dk/gen/page_consts.h`: the constants of `[page] consts`.
fn page_consts_h(sdk: &Sdk) -> String {
    let mut s = format!(
        "/* {HEADER} */\n/* sdk/include/dk/gen/page_consts.h -- the knob glyphs, the display of an effect parameter and the routes of an effect (dk_param_glyph, dk_page_add_fx_param, dk_fx_routes). */\n#ifndef DK_GEN_PAGE_CONSTS_H\n#define DK_GEN_PAGE_CONSTS_H\n\n"
    );
    for c in &sdk.page.consts {
        if let Some(d) = &c.doc {
            let _ = writeln!(s, "/* {d} */");
        }
        let _ = writeln!(s, "#define {} {}", c.name, c.value);
    }
    s.push_str("\n#endif /* DK_GEN_PAGE_CONSTS_H */\n");
    s
}

/// The outputs from the text of `sdk/sdk.toml`: (path relative to the repository root, text).
pub fn render(text: &str) -> Result<Vec<(String, String)>> {
    let sdk = parse(text)?;
    let mut gen_sdk = rust(&sdk);
    gen_sdk.push('\n');
    gen_sdk.push_str(&rust_api(&sdk)?);
    Ok(vec![
        (RUST_OUT.to_string(), gen_sdk),
        (PY_OUT.to_string(), python(&sdk)?),
        (INC_OUT.to_string(), machine_inc(&sdk)),
        (FX_INC_OUT.to_string(), fx_inc(&sdk)),
        (C_MACHINE_OUT.to_string(), machine_consts_h(&sdk)),
        (C_FX_OUT.to_string(), fx_consts_h(&sdk)),
        (C_LIMITS_OUT.to_string(), limits_h(&sdk)),
        (C_STATUS_OUT.to_string(), status_h(&sdk)),
        (C_SAMPLE_OUT.to_string(), sample_h(&sdk)?),
        (SAMPLE_INC_OUT.to_string(), sample_inc(&sdk)?),
        (STUB_INC_OUT.to_string(), stub_inc(&sdk)?),
        (PROTO_PY_OUT.to_string(), python_proto(&sdk)),
        (PROTO_RS_OUT.to_string(), rust_proto(&sdk)),
        (PROTO_TS_OUT.to_string(), ts_proto(&sdk)),
        (BULK_RS_OUT.to_string(), rust_bulk(&sdk)),
        (BULK_TS_OUT.to_string(), ts_bulk(&sdk)),
        (LIMITS_RS_OUT.to_string(), rust_limits(&sdk)),
        (SERVICES_RS_OUT.to_string(), rust_services(&sdk)),
        (C_MACHINE_VIEW_OUT.to_string(), machine_h(&sdk)?),
        (C_FX_VIEW_OUT.to_string(), fx_h(&sdk)?),
        (C_IMPORTS_OUT.to_string(), imports_h(&sdk)?),
        (C_PAGE_CONSTS_OUT.to_string(), page_consts_h(&sdk)),
        (C_RECORDS_OUT.to_string(), records_h(&sdk)),
        (C_LOG_KINDS_OUT.to_string(), log_kinds_h(&sdk)),
        (RULES_RS_OUT.to_string(), rules_rs(&sdk)?),
        (REGISTERS_MD_OUT.to_string(), registers_md(&sdk)),
    ])
}

/// What the runtime's ABI spec (`abigen`) takes from `sdk/sdk.toml`: the load result codes, the CAPACITY kinds and `SEL_MAX`.
pub(crate) struct AbiInputs {
    /// (name, code, text) from -1 down.
    pub(crate) codes: Vec<(String, i32, String)>,
    /// (name, kind) in kind order.
    pub(crate) kinds: Vec<(String, u8)>,
    /// (name, code, text) of `[load.state]` in code order.
    pub(crate) states: Vec<(String, u8, String)>,
    pub(crate) sel_max: u64,
    pub(crate) provider_max: u64,
}

/// `AbiInputs` of a `sdk/sdk.toml` text.
pub(crate) fn abi_inputs(text: &str) -> Result<AbiInputs> {
    let sdk = parse(text)?;
    Ok(AbiInputs {
        codes: by_code(&sdk.load.status)
            .into_iter()
            .map(|(n, s)| (n.clone(), s.code, s.text.clone()))
            .collect(),
        kinds: by_value(&kind_ids(&sdk))
            .into_iter()
            .map(|(n, k)| (n.clone(), k))
            .collect(),
        states: {
            let mut v: Vec<_> = sdk
                .load
                .state
                .iter()
                .map(|(n, s)| (n.clone(), s.code, s.text.clone()))
                .collect();
            v.sort_by_key(|x| x.1);
            v
        },
        sel_max: sdk.limits.max.modules,
        provider_max: sdk.limits.format.provider_max as u64,
    })
}

/// The files of `dkrt-abi` that a service file and the runtime share across the boundary (interfaces B and C), relative to the repository root. `gen_svc_abi.rs`
/// itself and the other files of the crate are not in the list.
pub const SVC_ABI_FILES: [&str; 8] = [
    "runtime/core/abi/src/service.rs",
    "runtime/core/abi/src/core_api.rs",
    "runtime/core/abi/src/link.rs",
    "runtime/core/abi/src/dsp.rs",
    "runtime/core/abi/src/registry.rs",
    "runtime/core/abi/src/core_imports.rs",
    "runtime/core/abi/src/platform.rs",
    // the slot offsets of the hook stubs: the image stubs and the dispatch code of a service must agree on them
    STUB_INC_OUT,
];

/// FNV-1a (32 bits) over each file as its name, a zero byte, its bytes and a zero byte, in the given order. Never 0 (0 means "no interface B or C" in the
/// header word).
pub fn svc_abi_hash(files: &[(&str, &[u8])]) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    let mut eat = |b: u8| {
        h ^= b as u32;
        h = h.wrapping_mul(0x0100_0193);
    };
    for (name, bytes) in files {
        name.bytes().for_each(&mut eat);
        eat(0);
        bytes.iter().copied().for_each(&mut eat);
        eat(0);
    }
    if h == 0 { 1 } else { h }
}

/// `runtime/core/abi/src/gen_svc_abi.rs`: the hash of `SVC_ABI_FILES` as read under `root`. `dkrt-abi` mixes the sizes of the shared structs into it.
fn svc_abi_rs(root: &std::path::Path) -> Result<String> {
    let mut bytes = vec![];
    for rel in SVC_ABI_FILES {
        let path = root.join(rel);
        bytes.push(std::fs::read(&path).map_err(|e| err!("{}: {e}", path.display()))?);
    }
    // The labels are part of the on-device ABI hash and predate the repository move.
    let labels = SVC_ABI_FILES.map(|path| {
        path.strip_prefix("runtime/core/").map_or_else(
            || path.to_string(),
            |suffix| format!("modules/core/runtime/{suffix}"),
        )
    });
    let files: Vec<_> = labels
        .iter()
        .zip(&bytes)
        .map(|(label, bytes)| (label.as_str(), bytes.as_slice()))
        .collect();
    Ok(format!(
        "// {HEADER}\n\n/// The hash of the boundary files of this crate (`patchkit::sdkgen::SVC_ABI_FILES`); `SVC_ABI` mixes the sizes of the shared structs into it.\npub const FILES_HASH: u32 = {:#010x};\n",
        svc_abi_hash(&files)
    ))
}

/// The outputs, reading `sdk/sdk.toml` and the runtime's `abi.toml` under the repository root.
pub fn generate(root: &std::path::Path) -> Result<Vec<(String, String)>> {
    let path = root.join(SOURCE);
    let text = std::fs::read_to_string(&path).map_err(|e| err!("{}: {e}", path.display()))?;
    let mut files = render(&text)?;
    let abi_path = root.join(crate::abigen::SOURCE);
    let abi =
        std::fs::read_to_string(&abi_path).map_err(|e| err!("{}: {e}", abi_path.display()))?;
    files.extend(crate::abigen::render(&abi, &abi_inputs(&text)?)?);
    files.push((SVC_ABI_OUT.to_string(), svc_abi_rs(root)?));
    files.extend(gen_exports(&parse(&text)?, root)?);
    // the device files are read from disk: not in the browser build
    #[cfg(not(target_arch = "wasm32"))]
    {
        let facts = crate::devgen::Facts::from_dir(&root.join("devices"))?;
        files.push((C_KEYS_OUT.to_string(), crate::devgen::keys_h(&facts)?));
    }
    Ok(files)
}

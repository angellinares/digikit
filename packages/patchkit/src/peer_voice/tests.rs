use super::*;
use crate::dko::{DkoReloc, DkoSection, DkoSymbol};

fn desc(words: [u32; 8]) -> String {
    words.iter().map(|w| format!("{w:08x}")).collect()
}

const MACHINE: [u32; 8] = [sdk::DK_MAGIC, sdk::DK_MACHINE_V1, 4, 2, 64, 16, 0, 0];

fn symbol(name: &str, section: &str, value: u64) -> DkoSymbol {
    DkoSymbol {
        name: name.into(),
        section: Some(section.into()),
        value,
        global: true,
    }
}

/// Two `rts` as text, `v_note_on` at 0 and `v_render` at 2, and `v_desc` in a data section.
fn object(desc_words: [u32; 8]) -> Dko {
    let section = |name: &str, kind: &str, hex: String| DkoSection {
        name: name.into(),
        kind: kind.into(),
        align: 4,
        size: hex.len() as u32 / 2,
        hex,
    };
    Dko {
        format: crate::dko::FORMAT,
        arch: "cf".into(),
        source_sha256: "0".repeat(64),
        toolchain: Default::default(),
        sections: vec![
            section(".text", "text", "4e754e75".into()),
            section(".rodata", "data", desc(desc_words)),
        ],
        symbols: vec![
            symbol("v_note_on", ".text", 0),
            symbol("v_render", ".text", 2),
            symbol("v_desc", ".rodata", 0),
        ],
        relocs: vec![],
    }
}

fn refused(object: &Dko, what: &str) {
    let error = parts("test/voice", object, "v").unwrap_err();
    assert!(error.0.contains(what), "{} lacks {what:?}", error.0);
}

#[test]
fn a_voice_object_gives_its_code_entries_and_descriptor() {
    let (code, header) = parts("test/voice", &object(MACHINE), "v").unwrap();
    assert_eq!(code, [0x4e, 0x75, 0x4e, 0x75]);
    assert_eq!(
        header,
        Header {
            device: 0,
            machine_key: 0,
            note_on: 0,
            render: 2,
            contract: sdk::DK_MACHINE_V1,
            n_params: 4,
            voices: 2,
            state_bytes: 64,
            state_clear_bytes: 16,
            code_bytes: 4,
            pool_offset: 0,
            pool_entries: 0,
            defaults: [NO_DEFAULT; DEFAULTS],
        }
    );
    let mut gated = MACHINE;
    gated[1] |= sdk::DK_MACHINE_GATE;
    assert!(parts("test/voice", &object(gated), "v").is_ok());
}

#[test]
fn only_a_mono_machine_with_local_code_and_a_valid_descriptor_is_packed() {
    let mut stereo = MACHINE;
    stereo[1] |= sdk::DK_MACHINE_STEREO;
    refused(&object(stereo), "mono machine");
    let mut wrong = MACHINE;
    wrong[0] ^= 1;
    refused(&object(wrong), "DK_MAGIC");
    let mut many = MACHINE;
    many[2] = sdk::DK_MAX_PARAMS + 1;
    refused(&object(many), "cannot play");
    let mut clear = MACHINE;
    clear[5] = clear[4] + 4;
    refused(&object(clear), "cannot play");
    let mut voices = MACHINE;
    voices[3] = 9;
    refused(&object(voices), "cannot play");

    let mut relocated = object(MACHINE);
    relocated.relocs.push(DkoReloc {
        section: ".text".into(),
        offset: 0,
        rtype: "cf.32".into(),
        symbol: "foreign".into(),
        addend: 0,
    });
    refused(&relocated, "without relocations");

    let mut missing = object(MACHINE);
    missing.symbols.retain(|s| s.name != "v_render");
    refused(&missing, "v_render");
    let mut extra = object(MACHINE);
    extra.sections.push(DkoSection {
        name: ".bss".into(),
        kind: "bss".into(),
        align: 4,
        size: 4,
        hex: String::new(),
    });
    refused(&extra, "no bss");

    // an entry in the middle of the six-byte `jmp (pc,d16)`-free `move.l #imm,d0` is no instruction start
    let mut middle = object(MACHINE);
    middle.sections[0].hex = "203c000000014e75".into();
    middle.sections[0].size = 8;
    middle.symbols[0].value = 0;
    middle.symbols[1].value = 2;
    refused(&middle, "start of an instruction");

    let mut far = object(MACHINE);
    far.sections[0].hex = "4ef940000000".into();
    far.sections[0].size = 6;
    refused(&far, "non-local");
    for (hex, what) in [
        ("f4e84e75", "unsupported"),
        ("0080", "truncated"),
        ("4e71", "falls through"),
    ] {
        let mut bad = object(MACHINE);
        bad.sections[0].hex = hex.into();
        bad.sections[0].size = hex.len() as u32 / 2;
        refused(&bad, what);
    }
    let mut big = object(MACHINE);
    big.sections[0].hex = "4e71".repeat(MAX_CODE_BYTES / 2 + 1);
    big.sections[0].size = (MAX_CODE_BYTES + 2) as u32;
    refused(&big, "fit");
}

#[test]
fn a_packed_voice_reads_back_and_a_damaged_one_is_refused() {
    let header = Header {
        device: 3,
        machine_key: 0x1234_5600,
        note_on: 2,
        render: 4,
        contract: sdk::DK_MACHINE_V1,
        n_params: 8,
        voices: 1,
        state_bytes: 32 + 4 * POOL_ENTRY_BYTES,
        state_clear_bytes: 32,
        code_bytes: 6,
        pool_offset: 32,
        pool_entries: 4,
        defaults: [
            0, 0x7f00, 0x4000, NO_DEFAULT, NO_DEFAULT, NO_DEFAULT, NO_DEFAULT, NO_DEFAULT,
        ],
    };
    let mut section = header.encode();
    assert_eq!(section.len(), HEADER_BYTES);
    section.extend_from_slice(&[0x4e, 0x71, 0x4e, 0x71, 0x4e, 0x75]);
    let (read, code) = Header::parse(&section).unwrap();
    assert_eq!(read, header);
    assert_eq!(code.len(), 6);

    let damaged = |edit: &dyn Fn(&mut Vec<u8>)| {
        let mut bytes = section.clone();
        edit(&mut bytes);
        Header::parse(&bytes).is_err()
    };
    assert!(damaged(&|b| b[0] ^= 1));
    assert!(damaged(&|b| b[7] = ABI as u8 + 1));
    assert!(damaged(&|b| b.truncate(HEADER_BYTES - 1)));
    assert!(damaged(&|b| b.push(0)));
    assert!(damaged(&|b| b[19] = 5)); // an odd entry
    assert!(damaged(&|b| b[19] = 6)); // an entry at the end of the code
    assert!(damaged(&|b| b[51] = 36)); // a pool table that starts after the cleared bytes but ends outside the state
    assert!(damaged(&|b| b[51] = 16)); // a pool table inside the cleared bytes
    assert!(damaged(&|b| b[55] = 5)); // one entry more than the state holds
    assert!(damaged(&|b| b[59] = 1)); // a default that is not a whole value (0x...0001)
}

/// `<prefix>_defaults`: a `dk_voice_defaults` next to the descriptor, packed as the value << 8 the peer reads (-1: none, absent: all none).
#[test]
fn voice_defaults_are_packed_as_knob_words_and_refused_when_they_do_not_fit() {
    let with_defaults = |values: [i32; 8]| {
        let mut o = object(MACHINE);
        for v in values {
            o.sections[1].hex.push_str(&format!("{:08x}", v as u32));
        }
        o.sections[1].size += 32;
        o.symbols.push(symbol("v_defaults", ".rodata", 32));
        o
    };
    // MACHINE declares 4 parameters
    let (_, header) = parts(
        "test/voice",
        &with_defaults([0, 127, 3, 255, -1, -1, -1, -1]),
        "v",
    )
    .unwrap();
    assert_eq!(
        header.defaults,
        [
            0, 0x7f00, 0x0300, 0xff00, NO_DEFAULT, NO_DEFAULT, NO_DEFAULT, NO_DEFAULT
        ]
    );
    let (_, header) = parts("test/voice", &object(MACHINE), "v").unwrap();
    assert_eq!(header.defaults, [NO_DEFAULT; DEFAULTS]);
    for bad in [
        [256, 0, 0, 0, -1, -1, -1, -1], // more than a knob word holds
        [-2, 0, 0, 0, -1, -1, -1, -1],  // neither a value nor none
        [0, 0, 0, 0, 5, -1, -1, -1],    // a default past n_params
    ] {
        refused(&with_defaults(bad), "v_defaults");
    }
}

/// `<prefix>_pool`: the two words of a `dk_voice_pool` next to the descriptor, packed into the header and checked against the state.
#[test]
fn a_voice_pool_table_is_packed_and_refused_when_it_does_not_fit() {
    let with_pool = |offset: u32, entries: u32| {
        let mut o = object(MACHINE);
        o.sections[1]
            .hex
            .push_str(&format!("{offset:08x}{entries:08x}"));
        o.sections[1].size += 8;
        o.symbols.push(symbol("v_pool", ".rodata", 32));
        o
    };
    // MACHINE: 64 bytes of state, 16 of them cleared
    let (_, header) = parts("test/voice", &with_pool(16, 1), "v").unwrap();
    assert_eq!((header.pool_offset, header.pool_entries), (16, 1));
    let (_, header) = parts("test/voice", &with_pool(32, 1), "v").unwrap();
    assert_eq!((header.pool_offset, header.pool_entries), (32, 1));
    let (_, header) = parts("test/voice", &object(MACHINE), "v").unwrap();
    assert_eq!((header.pool_offset, header.pool_entries), (0, 0));
    assert!(parts("test/voice", &with_pool(0, 0), "v").is_ok());
    for (offset, entries) in [(8, 1), (60, 1), (18, 1), (16, 3), (16, 0)] {
        refused(&with_pool(offset, entries), "v_pool");
    }
    let mut elsewhere = with_pool(16, 1);
    elsewhere.sections.push(DkoSection {
        name: ".data".into(),
        kind: "data".into(),
        align: 4,
        size: 0,
        hex: String::new(),
    });
    elsewhere.symbols.last_mut().unwrap().section = Some(".text".into());
    refused(&elsewhere, "data section");
}

/// `runtime/platform/peer-audio/src/peer/payload.h` is the peer's copy of the format: the numbers
/// must be those of the packer.
#[test]
fn the_peer_header_describes_the_format_that_is_packed() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let header =
        std::fs::read_to_string(root.join("runtime/platform/peer-audio/src/peer/payload.h"))
            .unwrap();
    let value = |name: &str| -> u32 {
        let line = header
            .lines()
            .find(|l| l.trim_start().starts_with(name) && l.contains('='))
            .unwrap_or_else(|| panic!("payload.h has no {name}"));
        let text = line.split('=').nth(1).unwrap();
        let text = text
            .split("/*")
            .next()
            .unwrap()
            .trim()
            .trim_end_matches(',');
        match text.strip_prefix("0x") {
            Some(hex) => u32::from_str_radix(hex, 16).unwrap(),
            None => text.parse().unwrap(),
        }
    };
    assert_eq!(value("PEER_VOICE_MAGIC"), MAGIC);
    assert_eq!(value("PEER_VOICE_ABI"), ABI);
    assert_eq!(value("PEER_VOICE_HEADER_BYTES") as usize, HEADER_BYTES);
    // word order: the fields of `Header::words`
    let words = [
        "W_MAGIC",
        "W_ABI",
        "W_DEVICE",
        "W_MACHINE_KEY",
        "W_NOTE_ON",
        "W_RENDER",
        "W_CONTRACT",
        "W_N_PARAMS",
        "W_VOICES",
        "W_STATE_BYTES",
        "W_STATE_CLEAR_BYTES",
        "W_CODE_BYTES",
        "W_POOL_OFFSET",
        "W_POOL_ENTRIES",
        "W_DEFAULT",
    ];
    for (i, word) in words.iter().enumerate() {
        assert_eq!(value(&format!("PEER_VOICE_{word}")), i as u32, "{word}");
    }
    assert_eq!(value("PEER_VOICE_DEFAULTS") as usize, DEFAULTS);
    assert!(header.contains(&format!("#define PEER_VOICE_NO_DEFAULT {NO_DEFAULT:#x}u")));
    // the default words fill the rest of the header
    assert_eq!(
        value("PEER_VOICE_WORDS") as usize,
        words.len() - 1 + DEFAULTS
    );
    assert_eq!(HEADER_BYTES, 4 * (words.len() - 1 + DEFAULTS));

    // the code a slot holds is the device's `voice_code_bytes`
    let device = std::fs::read_dir(root.join("devices"))
        .unwrap()
        .filter_map(|e| std::fs::read_to_string(e.unwrap().path()).ok())
        .find(|text| text.contains("[adapter.peer_audio]"))
        .unwrap();
    let line = device
        .lines()
        .find(|l| l.starts_with("voice_code_bytes"))
        .unwrap();
    let bytes = line.split('=').nth(1).unwrap().trim();
    assert_eq!(
        u32::from_str_radix(bytes.trim_start_matches("0x"), 16).unwrap() as usize,
        MAX_CODE_BYTES
    );
}

#[test]
fn a_compiled_fixture_packs_with_its_machine_key_and_target() {
    use crate::module::{LibrarySource, selected_library};
    use crate::pack::{PackOptions, pack_module};

    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    if !crate::build::toolchain::Env::new(&root).m68k_or_skip() {
        return;
    }
    let ids = ["test/sine".into()];
    let lib = selected_library(&root, &LibrarySource::default(), false, &ids, &ids).unwrap();
    let id = &ids[0];
    let target = &lib
        .get(id)
        .unwrap()
        .manifest
        .object
        .iter()
        .find(|r| r.place == PLACE)
        .unwrap()
        .devices[0];
    let packed = pack_module(
        &lib,
        id,
        &PackOptions {
            device: Some(target.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let (header, code) = Header::parse(&packed.dkm.dsp).unwrap();
    assert_eq!(header.device, register::device_id(target).unwrap());
    assert_eq!(header.machine_key, register::machine_key(id, "sine"));
    assert_eq!(header.contract & 0xff, sdk::DK_MACHINE_V1);
    assert_eq!(header.n_params, 0);
    assert_eq!(header.voices, 8);
    assert!(header.state_bytes >= header.state_clear_bytes && header.state_bytes % 4 == 0);
    assert_eq!(code.len(), header.code_bytes as usize);
    assert_ne!(header.note_on, header.render);
}

#[test]
fn a_peer_voice_may_hold_a_word_that_is_a_protected_window_of_main() {
    // the peer CPU has its own address map: 0x10000000 is a fixed-point constant here, not MAIN's FlexBus window
    let mut voice = object(MACHINE);
    voice.sections[1].hex.push_str("10000000");
    voice.sections[1].size += 4;
    let text = "[module]\nid = \"test/voice\"\nversion = \"0.1.0\"\nname = \"V\"\ncategory = \"test\"\ntype = \"machine\"\n\
                author = \"digikit\"\nstatus = \"experimental\"\nsummary = \"s\"\ndynamic = true\n[[machine]]\nid = \"v\"\n";
    let module = Module::from_parts(text, &|_| Ok(String::new())).unwrap();
    let peer = crate::devdata::all()
        .iter()
        .find(|d| d.identity.capabilities.dsp == "peer")
        .map(|d| d.short.clone())
        .unwrap();
    let packed = sections(&module, "test/voice", &peer, &voice);
    assert!(
        packed.is_ok_and(|s| !s.dsp.is_empty()),
        "a peer voice with the word packs"
    );
}

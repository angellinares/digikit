//! The runtime a packed file needs when it carries the processor part (`PART_PROCESSOR`): an older header parser refuses the unknown tag,
//! so the file declares `[runtime] processor_part` and meets a version refusal first. A file without the part keeps the table floor.

use patchkit::dkm;
use patchkit::module::Library;
use std::path::PathBuf;

const RUNTIME_WORD: usize = 0x30;

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn opts() -> dkm::Options {
    dkm::Options {
        name: "test/x".into(),
        version: 0x010203,
        trace: false,
        stereo: false,
        gate: false,
        service: None,
        payloads: vec![],
    }
}

fn needed(file: &[u8]) -> u32 {
    u32::from_be_bytes(file[RUNTIME_WORD..RUNTIME_WORD + 4].try_into().unwrap()) & !(1 << 31)
}

#[test]
fn a_file_with_the_processor_part_needs_the_patch_that_knows_it() {
    let Some(lib) = Library::scan_repo_or_skip(&root()) else {
        return;
    };
    let m = lib.get("test/dyn-crash").unwrap();
    let plain = m.objects.iter().find(|o| o.arch == "cf").unwrap();
    let table = patchkit::sdkgen::table_runtime();
    let floor = patchkit::sdkgen::processor_part_runtime();
    assert!(
        floor > table,
        "the part has its own floor above the table floor"
    );
    assert_eq!(needed(&dkm::pack(plain, &opts()).unwrap()), table);

    let mut with = plain.clone();
    let mut part = with.sections[0].clone();
    part.name = ".rodata._RNvCs0_9some_crate16DK_SVC_PROCESSOR".into();
    part.kind = "rodata".into();
    with.sections.push(part);
    with.stamp_isa(); // the part is an edit of the built object: its ISA record is for the bytes it holds now
    assert_eq!(needed(&dkm::pack(&with, &opts()).unwrap()), floor);
}

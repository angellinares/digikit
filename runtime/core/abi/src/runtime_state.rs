//! `State`: all runtime state in one object a host can peek (`DKRT_STATE` in plan.json symbols), and the rules about it that the resident core and the system package both
//! use. The runtime owns the static; the package reaches it through a pointer of the resident table.
use crate::module::Module;
use crate::MAX_MODULES;
use dkrt_sdk::RUNTIME_VERSION;

pub const LOG_ENTRIES: usize = 16;
pub const STATE_MAGIC: u32 = 0x444b_5254; // "DKRT"

/// One entry of the runtime log in `State`: part of the layout the major version of the resident table covers.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct LogEntry {
    pub msg: [u8; 24],
    pub value: u32,
}

/// All runtime state, one object a host can peek (`DKRT_STATE` in plan.json symbols). The layout is part of what host tools read (symbol offsets) and, for the part the
/// package sees (`PackageState`), of the major version of the resident table (`resident.rs`). `A` is what sits where the arena keeps its own words: the resident core
/// has them (`ArenaBook`), the package gets them as opaque words (`ArenaWords`) and uses the arena through the table's `ArenaFns`.
#[repr(C)]
pub struct StateOf<A> {
    pub magic: u32,
    pub runtime: u32,
    pub ticks: u32,
    pub last_result: i32,
    pub loads: u32,
    pub tick_calls: u32,
    pub arena: A,
    pub log_next: u32,
    pub modules: [Module; MAX_MODULES],
    pub log: [LogEntry; LOG_ENTRIES],
    /// The bytes the system package takes in its block (`BodyHeader::placed_bytes`): stage 1 sets it when it places the package and clears it when the block is given back, so it is 0
    /// with no package. The capacity report (`CAPK_PACKAGE`) reads it. Appended at the end: the offsets before it do not move.
    pub package_bytes: u32,
}

/// The arena's own words in `State` (resident only; the arena owns them).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ArenaBook {
    /// Head of the arena free list (address of the first free block, 0 = none).
    pub free_head: u32,
    pub lo: u32,
    pub hi: u32,
}

/// The arena's words as the package sees them: three words it does not read.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ArenaWords([u32; 3]);

/// `DKRT_STATE`, whole: the resident core's view.
pub type State = StateOf<ArenaBook>;

/// What the package reaches through the resident table (`Views::state`): the same layout, without the arena's fields. Its layout is part of the major version.
pub type PackageState = StateOf<ArenaWords>;

/// Bit 31 of the `.dkm` header word at 0x30: the module was built with `DK_TRACE`; the other bits are the runtime version it needs.
pub const FLAG_TRACE: u32 = 1 << 31;

/// Whether this runtime loads a module that needs runtime version `needs` (the header word at 0x30, packed major << 16 | minor << 8 | patch,
/// the newest `since` of the imports it links; 0: it links none). 0.x semver: another major or minor than the runtime's refuses, and so does
/// a higher patch (a patch only adds). The trace flag is not part of the version.
pub fn runtime_accepts(needs: u32) -> bool {
    accepts_on(RUNTIME_VERSION, needs)
}

/// [`runtime_accepts`] for a runtime of version `runtime`.
fn accepts_on(runtime: u32, needs: u32) -> bool {
    let needs = needs & !FLAG_TRACE;
    needs == 0 || (needs >> 8 == runtime >> 8 && needs & 255 <= runtime & 255)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::mem::{offset_of, size_of};

    /// A file packed for this runtime's MINOR (every file carries at least the table floor, `x.y.0`) is refused by the runtime of the MINOR before it, with a version
    /// refusal and no reading of its words: the wire change of a MINOR (0.14.0: the `HOOKS` entry word) never reaches an older loader.
    #[test]
    fn a_file_of_this_minor_is_refused_by_the_runtime_of_the_previous_minor() {
        let file = RUNTIME_VERSION & !255;
        assert!(runtime_accepts(file));
        assert!(!accepts_on(RUNTIME_VERSION - 0x100, file));
        assert!(!accepts_on(RUNTIME_VERSION - 0x100 | 255, file));
        assert!(accepts_on(RUNTIME_VERSION, file | FLAG_TRACE));
    }

    /// A file that carries the processor part declares 0.14.1: the runtime 0.14.0, whose header parser refuses the unknown tag, answers with a
    /// version refusal, and 0.14.1 loads it. A file without the part stays at 0.14.0 and loads on both.
    #[test]
    fn the_processor_part_file_is_refused_by_0_14_0_and_loaded_by_0_14_1() {
        const V0_14_0: u32 = 0x000e00;
        const V0_14_1: u32 = 0x000e01;
        assert!(!accepts_on(V0_14_0, V0_14_1));
        assert!(accepts_on(V0_14_1, V0_14_1 | FLAG_TRACE));
        assert!(accepts_on(V0_14_0, V0_14_0));
        assert!(accepts_on(V0_14_1, V0_14_0));
    }

    /// The package's view is the resident state with the arena words opaque: every field at the same offset, the whole the same size.
    #[test]
    fn the_package_view_is_the_state_layout() {
        assert_eq!(size_of::<ArenaBook>(), size_of::<ArenaWords>());
        assert_eq!(size_of::<State>(), size_of::<PackageState>());
        assert_eq!(offset_of!(State, magic), offset_of!(PackageState, magic));
        assert_eq!(
            offset_of!(State, tick_calls),
            offset_of!(PackageState, tick_calls)
        );
        assert_eq!(offset_of!(State, arena), offset_of!(PackageState, arena));
        assert_eq!(
            offset_of!(State, log_next),
            offset_of!(PackageState, log_next)
        );
        assert_eq!(
            offset_of!(State, modules),
            offset_of!(PackageState, modules)
        );
        assert_eq!(offset_of!(State, log), offset_of!(PackageState, log));
        assert_eq!(
            offset_of!(State, package_bytes),
            offset_of!(PackageState, package_bytes)
        );
    }

    /// The arena words that the health proof of patchkit reads stay where they were: after the six words, `free_head`, `lo`, `hi`.
    #[test]
    fn the_arena_words_keep_their_offsets() {
        assert_eq!(offset_of!(State, arena), 24);
        assert_eq!(offset_of!(ArenaBook, lo), 4);
        assert_eq!(offset_of!(ArenaBook, hi), 8);
    }
}

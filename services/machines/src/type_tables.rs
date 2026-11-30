//! The firmware's per-type tables of a run-time machine type: the names, the permission longs, the per-type byte, the page map and the boot-built reverse maps (the three RAM
//! tables). `core/rows` reserves a row of each for every run-time type and says in `rows_info` where it is and how wide (words `NAMES` to `PERTYPE`, `PAGEMAP` and words 110 to
//! 119); a table the device does not have has address 0 and is skipped. `fill` writes the rows of a type for a machine, `release` gives them back to the free row, so one path
//! serves every device.
use dkrt_abi::core_api::CoreApi;
use dkrt_abi::mem::iw;
use dkrt_svc_rows::rows_info::w;

/// The boot-built reverse maps of the firmware: the long of (type, key) holds the parameter code. The third column is the word of `rows_info` with the key of the map's first
/// long, the first is where the stock builder (`FUN_400a5ec4` of the peer-CPU device's firmware) reads the key from a parameter row: the row's word 1 (the index of the parameter in the machine's
/// frame), the high halfword of its word 6, its word 7.
const BY_SLOT: u32 = 0;
const BY_KIND: u32 = 1;
const BY_KEY: u32 = 2;
const MAPS: [(u32, usize, usize); 3] = [
    (BY_SLOT, w::RAM_A, w::RAM_KEY_A),
    (BY_KIND, w::RAM_B, w::RAM_KEY_B),
    (BY_KEY, w::RAM_C, w::RAM_KEY_C),
];

/// The words of the name, permission and byte tables of type `from`, copied to type `ty`, with the descriptor strings `long` and `short`.
unsafe fn write_names<C: CoreApi>(
    core: &C,
    inf: *const u32,
    ty: u32,
    from: u32,
    long: u32,
    short: u32,
) {
    let names = iw(inf, w::NAMES);
    let stride = iw(inf, w::NAME_STRIDE);
    if names != 0 {
        let row = names + stride * ty;
        core.wr(row, long);
        core.wr(row + 4, short);
        // the words behind the two strings are the clone's
        let mut off = 8;
        while off < stride {
            core.wr(row + off, core.rd(names + stride * from + off));
            off += 4;
        }
    }
    let permit = iw(inf, w::PERMIT);
    if permit != 0 {
        let stride = iw(inf, w::PERMIT_STRIDE);
        let mut off = 0;
        while off < stride {
            core.wr(
                permit + stride * ty + off,
                core.rd(permit + stride * from + off),
            );
            off += 4;
        }
    }
    let per_type = iw(inf, w::PERTYPE);
    if per_type != 0 {
        core.wr8(per_type + ty, core.rd8(per_type + from));
    }
}

/// The parameter row of `code` in the firmware's table; its words are read as the stock builder reads them.
unsafe fn param_row(inf: *const u32, code: u32) -> u32 {
    iw(inf, w::P_TABLE) + code * iw(inf, w::PF_SIZE)
}

/// Type `ty`'s long `index` of RAM table `table` (word of `rows_info`), when the device has the table.
unsafe fn ram_long(inf: *const u32, table: usize, ty: u32, index: u32) -> u32 {
    iw(inf, table) + 4 * (ty * iw(inf, w::RAM_LONGS) + index)
}

/// Clear the reverse-map longs of type `ty`.
unsafe fn clear_maps<C: CoreApi>(core: &C, inf: *const u32, ty: u32) {
    for (_, table, _) in MAPS {
        if iw(inf, table) != 0 {
            let mut i = 0;
            while i < iw(inf, w::RAM_LONGS) {
                core.wr(ram_long(inf, table, ty, i), 0);
                i += 1;
            }
        }
    }
}

/// The stock builder's writes for one parameter row of type `ty`: a long of each map the row's key reaches.
unsafe fn write_maps<C: CoreApi>(core: &C, inf: *const u32, ty: u32, code: u32) {
    let row = param_row(inf, code);
    for (map, table, key) in MAPS {
        if iw(inf, table) == 0 {
            continue;
        }
        // no `match`: a jump table would put data into the code section
        let index = if map == BY_SLOT {
            core.rd(row + 4).wrapping_sub(iw(inf, key))
        } else if map == BY_KIND {
            // a halfword key is compared as one (a key of -1 reaches nothing)
            let kind = (core.rd(row + 0x18) >> 16) as u16;
            kind.wrapping_sub(iw(inf, key) as u16) as u32
        } else {
            core.rd(row + 0x1c).wrapping_sub(iw(inf, key))
        };
        if index < iw(inf, w::RAM_LONGS) {
            core.wr(ram_long(inf, table, ty, index), code);
        }
    }
}

/// The page map row of type `ty`: the words of the clone's row, where a word names a parameter of the clone, the machine's parameter at the same slot (`knobs`, its rows' codes)
/// or else the empty word of the gap row below the run-time range.
unsafe fn write_page_map<C: CoreApi>(
    core: &C,
    inf: *const u32,
    ty: u32,
    clone: u32,
    knobs: &[u32],
) {
    let map = iw(inf, w::PAGEMAP);
    let stride = iw(inf, w::PAGEMAP_STRIDE);
    if map == 0 {
        return;
    }
    let none = core.rd(map + stride * (iw(inf, w::M_DYN0) - 1));
    let rows = iw(inf, w::P_DYN0) + iw(inf, w::P_DYN_N);
    let mut off = 0;
    while off < stride {
        let v = core.rd(map + stride * clone + off);
        let mut out = v;
        if v != none && v < rows && core.rd(param_row(inf, v)) == clone {
            let slot = core.rd(param_row(inf, v) + 4);
            out = none;
            for &c in knobs {
                if c != 0 && core.rd(param_row(inf, c) + 4) == slot {
                    out = c;
                }
            }
        }
        core.wr(map + stride * ty + off, out);
        off += 4;
    }
}

/// Fill every per-type table row of run-time type `ty` for a machine cloned from stock type `clone`: names and the words that follow them, the permission, the byte, the page
/// map and the reverse maps. `knobs` are the parameter codes of the machine's knobs (0: none).
///
/// # Safety
/// `inf` is the image's `rows_info`; `ty` is a run-time type.
pub(crate) unsafe fn fill<C: CoreApi>(
    core: &C,
    inf: *const u32,
    ty: u32,
    clone: u32,
    long: u32,
    short: u32,
    knobs: &[u32],
) {
    write_names(core, inf, ty, clone, long, short);
    write_page_map(core, inf, ty, clone, knobs);
    clear_maps(core, inf, ty);
    for &code in knobs {
        if code != 0 {
            write_maps(core, inf, ty, code);
        }
    }
}

/// The tables of `ty` back to the free row: the words of type 0 with the strings `long` and `short`, an empty reverse map and the page map of the gap row below the run-time
/// range.
///
/// # Safety
/// As `fill`.
pub(crate) unsafe fn release<C: CoreApi>(
    core: &C,
    inf: *const u32,
    ty: u32,
    long: u32,
    short: u32,
) {
    write_names(core, inf, ty, 0, long, short);
    let map = iw(inf, w::PAGEMAP);
    if map != 0 {
        let stride = iw(inf, w::PAGEMAP_STRIDE);
        let gap = iw(inf, w::M_DYN0) - 1;
        let mut off = 0;
        while off < stride {
            core.wr(map + stride * ty + off, core.rd(map + stride * gap + off));
            off += 4;
        }
    }
    clear_maps(core, inf, ty);
}

#[cfg(test)]
mod tests;

# Runtime RAM budget on the tight device, and ranked cuts

Static read of the committed objects (`runtime/core/build/runtime.dko.json`, `package.dko.json`, `runtime/apps/digikit-menu/build/digikit-menu.dko.json`) and of the patch plans that `patchkit apply` writes, all on main c0c11ebc7. Nothing was run on a device or in the emulator. Marks: **[D]** measured once here, **[O]** open. Firmware: DT2 1.17, DN2 1.12, Syntakt 1.42.

## 1. Reproduce
```
dist/patchkit/patchkit --root . apply --firmware firmware/Digitakt_II_OS1.17.syx -o OUT/dt2.syx --plan OUT/dt2.plan.json --addrmap OUT/dt2.map.json
dist/patchkit/patchkit --root . size --set device --device dt2 --firmware firmware/Digitakt_II_OS1.17.syx --top 30
```
The plan's `regions["cf.expansion"]` is `[used, region size]`; its `writes` with `kind = "place"` are the objects. Per-symbol tables: the `sections` of a `.dko.json` (`name`, `kind` text/data/bss, `size`); Rust names are v0 mangled (read the `<len><ident>` pairs). The DKSP body header (word offsets 0x30..: entry, image, bss, relocs) gives the package's placed size: `32 + image + max(4*relocs, bss)`.

## 2. The map of cf.expansion [D]
| Device | Region | Used | Free |
| --- | --- | --- | --- |
| DT2 1.17 | 0x47e8b000-0x47fe0000, 1,396,736 | 1,345,464 | **51,272** |
| DN2 1.12 | 0x4671a000-0x47fe0000, 25,976,832 | 1,284,280 | 24,692,552 |
| Syntakt 1.42 | 0x478c0000-0x47bf0000, 3,342,336 | 1,245,428 | 2,096,908 |

Only DT2 is tight. DT2 objects placed (patch set `device`, 14 modules, end of the last object 0x47fd362c, then the 396-byte patch record):

| Owner | Bytes | Note |
| --- | --- | --- |
| core/runtime | 1,225,740 | one object of 1,225,072 (text 125,878, data+rodata 6,996, bss 1,092,000, alignment) plus 668 of hook tails |
| core/sample-pool | 56,540 | one object of 56,276 |
| core/rows | 22,538 | pf_table section 19,020; params, machines registries 2,384 |
| core/ui | 15,996 | object 15,848 |
| core/plusdrive-write | 8,544 | |
| core/usb-bulk, usb-bulk-audio | 5,548 + 1,372 | |
| lfo-table, dsp-link, dyndsp, input, health, sdhc-large, platform, dynfx | 2,736 + 1,936 + 1,800 + 844 + 816 + 356 + 220 + 32 | |

DN2 and Syntakt carry the same runtime object (1,225,740). Syntakt has no sample-pool, rows or usb modules; its container has 119.5 KB free and a bootstrap margin of 8.0 KB (finding 159), so it is flash-bound, not RAM-bound.

### The runtime's bss (1,092,000 B) and the package block at run time [D]
| Symbol | Bytes | Use |
| --- | --- | --- |
| DKRT_ARENA | 524,288 | module code, data, bss and DSP code buffers (`ARENA_BYTES`) |
| DKRT_PKG | 327,680 | the system package, placed by stage 1 (`PACKAGE_BYTES`) |
| DKRT_STAGE | 131,072 | staging buffer (`STAGE_BYTES`) |
| other | 108,960 | table below |

The package body in the committed DKSP is 251,452 image + 73,524 bss + 6,153 relocs: placed **325,008** of 327,680, so the block has **2,672 B headroom (99.2% full)** [D]. The body is `package.dko` (non-bss 235,951, bss 57,876) with the menu part (text 12,742, data 2,607, bss 15,618) merged in. Any package growth fails `patchkit syspkg build` before the block can shrink.

Other bss, top: DKRT_UPLOAD_BUF 36,896; DKRT_SDK_BUF 17,408; DKRT_IO_TASK 16,496 (16 KiB stack); DKRT_SETTINGS 8,192; DKRT_AUX_TASK 4,208; store_writer PEND 4,132; storage_adapter SCRATCH 4,096 and RAW_PAGE 3,232; transport RWIRE 1,100 and RBODY 880; SAFE_BUF 1,024; DKRT_LOG 1,024; DKRT_STATE 908; watch W 834. The top eight are 94,000 B; the remaining ~110 symbols are about 15 KB.

## 3. Per-symbol size tables [D]
### Resident text (125,878 text + 6,996 data)
By crate and first module (text+data): dkrt::storage 27,573; dkrt_sdk::store 16,568; dkrt::resident 9,862; dkrt_abi::sha256 7,778; dkrt::store_cmds 7,198; dkrt::boot 7,118; export dkrt_tick 5,618; dkrt_sdk::settings 5,010; consts/strings 3,919; dkrt_sdk::fault 2,696; dkrt::settings 2,622; dkrt_sdk::sel 2,072. Largest functions: sha256 `Sha256::block` 7,112; `dkrt_tick` 5,618; `boot::run` (RealBootEnv) 5,556; `storage_adapter::store_next` 2,984; `store_writer::begin` 2,374; `catalog::CatalogOpen::step` 2,190; `store::commit_at` 1,562; `resident::platform::stat_head` 1,460; `fault::rows` 1,458; `store_writer::close_inner` 1,410. The largest data: a 1,031-byte rodata string block, `store_writer::UP` 634, the sha256 K table 256.

### Package text (209,140 text + 26,811 data)
`dkrt::package` is 144,510 of 235,951 (61%). Functions: `sha256::block` 7,112; `scan::dkrt_scan` 5,924; loader/lifecycle generic instances named after `TablePlatform`/`RealRegistry` (17 each, 9,522 and 6,200 B in total, e.g. `reload` 3,876, `loader::commit` 3,718, `lifecycle::rt` 3,134 + 2,582 + 2,338); `lifecycle::manager::bring_up` 5,870 in two copies; `files` 2,940; `package::hooks` 2,834; `module_ui::locked` 2,784. Data: `package::files` 10,220; `imports` 2,584; three 1.9-2.2 KB globals; sha256 K 256. dkneeds::keys 9,346 and dkrt_lifecycle::manager 13,070 are the other big crate groups.

### Package bss (57,876) and the menu's 15,618
`loader::LOADER` 20,978; `module_ui::REGISTRY` 17,652; `lifecycle::rt::device::RT` 10,646; `scan::LIST` 2,304; `link::LINK` 2,182; `resident::table::GROUPS` 832; `DKRT_DSP` 800; everything else under 520 each. [O] what sets the LOADER and REGISTRY sizes (worst-case MAX_* products); not traced here.

## 4. fmt, panic paths, monomorphisation [D]
- `core::fmt` (Formatter, `pad_integral`, `fmt::num`): 1,076 + 328 B and 13-14 sections about 1.7 KB in each object. Small: the crates avoid `format!` and `Debug`. Cutting it saves at most about 1.7 KB in each object.
- Panic: `panic = "abort"`, `opt-level = "s"`, no LTO. Panic-named text 840 B resident, 2,744 B in the package (`str::slice_error_fail_rt` 896, `slice_index_fail` 256, `panic_fmt` 52). Call sites to panic symbols: resident 179 (114 `panic_bounds_check`, 34 `slice_index_fail`, 8 `unwrap_failed`), package 534 (277 bounds, 180 slice index, 12 unwrap). At roughly 8 to 12 bytes of argument set-up per site that is **[O] estimate** 1.5-2 KB resident and 4.5-6 KB in the package; `get_unchecked` or iterator rewrites remove the checks but give up safety, and they are not worth it before the larger items below.
- Duplicated across the two objects: 71 sections, 15,148 B in the package are byte-identical to a resident section: sha256 `block` 7,112, `Formatter::pad_integral` 572, `memmove` 478 and `copy_forward` 414, `settings::module_key` 450, `resident::check` 404, `str::count` 364, and a 528-byte rodata string. The package could reach the sha256 and the compiler builtins through the resident table (`resident::TABLE`) instead of carrying them: up to about 8 KB package text for sha256 alone.
- Monomorphisation inside one object: identical function bodies duplicated 1,504 B (resident) and 1,202 B (package); `begin` x3 (2,730), `commit_at` x2 (2,312), `step` x2 (2,234) are different instances that share code shape. The loader and lifecycle generics are instantiated once per concrete platform and registry type, so there is no per-type blow-up to remove. Savings under 3 KB each; low value.
- Tables sized by worst case: the arena, package block and stage are the whole story at the megabyte scale (section 5); package `LOADER` + `REGISTRY` + `RT` are 49,276 B of worst-case-sized bss **[O]**.

## 5. The three big buffers [D]/[O]
- **STAGE (131,072).** Users: `storage/store.rs` (`open`, `find`, `scan` of the store table and `load_to_stage` of one `.dkm`), `storage/card.rs` (the card check reads 64 KiB chunks, `CHUNK_SECTORS = 128`, and the card write sends from it), `boot_env.rs` (stage 1 streams the package through it at boot). Not needed in steady state: only loads, store scans, card checks and uploads touch it. Its limit is also the SDK contract (`stage_bytes` in `sdk/sdk.toml`: patchkit refuses a larger `.dkm`). The largest `.dkm` that the repo packs for DT2 is 54,338 B (tb303; next shot 28,688, sharc-probe 28,208, dsp-facts 26,718), so 64 KiB would hold every shipped module. [O] how the store directory scan uses the same capacity (`STAGE_BYTES` is passed as the table bound), and what the largest user store holds.
- **ARENA (524,288).** Sizes come from `needs` (`arena` + `arena_xfer`). Of the 69 packed DT2 modules the largest are probe 99,616, usb-fast 74,864, file-write 68,544 (two modules), tb303 54,096, debug 46,160, shot 34,272; the sum of all 69 is 463,808 + 114,704 transfer. Product-like selections stay far below the arena: usb-fast 74,864 + project-manager 5,840 + project-user 4,944 is under 90 KB. The eight-module selection of the largest test modules (473,648) is the only case that comes near it. `abi.toml` requires `arena_bytes` equal on every device, so DN2 (24.7 MB free) pays the same bytes as DT2.
- **PACKAGE (327,680).** 99.2% full (above); no room to shrink without a smaller package.
- **UPLOAD_BUF (36,896).** Holds a SysEx upload request (`MAX_REQUEST_WIRE` 40,960 on the wire); used only while an upload runs. [O] whether it can alias STAGE (the card write sends from STAGE during an upload commit, so a straight alias is unproven).

## 6. Ranked cuts (DT2 free is 51,272 today)
| # | Cut | Saves | Effort | Risk | Layer |
| --- | --- | --- | --- | --- | --- |
| 1 | Make the arena per device: place it from `[limits] arena_bytes` of the device file at patch time (a placed region, not a static array); DT2 at 256 KiB | 262,144 on DT2 | High: the abi const, device checks, fit and capacity code assume one value | Medium: a DT2 selection above 256 KiB would be refused (none shipped) | Resident (flashed image) and patchkit |
| 2 | Halve STAGE to 65,536 (max `.dkm` 64 KiB; `CHUNK_SECTORS` stays 128) | 65,536 on all devices | Low to medium: abi const, `sdk.toml`, device files, a limits test | Low to medium: lowers the module-size contract; store-scan capacity open | Resident, SDK contract |
| 3 | Fold UPLOAD_BUF into STAGE or the arena top | 36,896 | Medium | Medium: the upload commit and the card write overlap | Resident |
| 4 | The package takes sha256 and shared builtins from the resident table; then lower `PACKAGE_BYTES` to what remains plus margin | about 8 KB (sha256) up to 15,148 B of identical sections; `PACKAGE_BYTES` can then drop by the same amount | Medium: a table entry and an ABI minor | Low | Package ships on the card; the table entry needs a flashed resident |
| 5 | Shrink package bss (`LOADER` 20,978, `REGISTRY` 17,652, `RT` 10,646) to sizes real limits need, then lower `PACKAGE_BYTES` | up to about 15 KB after a trace [O] | Medium | Low to medium | Package, `PACKAGE_BYTES` in the resident |
| 6 | Smaller IO task stack (16 KiB) and SDK_BUF (17,408) after a high-water measurement | up to about 10 KB [O] | Low (measure first) | Medium: stack overflow | Resident |
| 7 | Unchecked indexing and fmt removal in both objects | about 2 KB resident, 6 to 8 KB package (**[O]** estimate) | High across many files | Medium: safety | Both |
| 8 | Resident text: 126 KB of text has no large single item (sha256 7.1 KB, boot 5.6 KB, tick 5.6 KB) | under 5 KB | High | Low | Resident |

Cuts 1 to 3 alone free about 365 KB on DT2 and 66 KB on the others. The largest cheap step is cut 2; cut 1 is the one that matters for headroom.

## 7. Open
- [O] The sample-pool object (56,540) and rows pf_table (19,020) on DT2: what share is bss and whether the pool is sized for the device.
- [O] Whether `cf.expansion` is the only free RAM on DT2 (other DDR, finding 158 and 106); the arena could live outside it.
- [O] Real arena use after a boot (`dkrt_capacity` CAPK_ARENA) on a card with the usual selection.

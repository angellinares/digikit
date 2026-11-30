# Syntakt OS 1.42: why a patched image does not fit the OS-upgrade stage, and what can shrink it

Marks: **[D]** measured or read once here (static; `patchkit apply` on `firmware/Syntakt_OS1.42.syx` with a scratch copy of the port that raises `container_max`; nothing flashed, no emulator, nothing built); **[O]** open. Context: [01](01-container-and-patching.md) "Container", "Staging limit", [70](70-syntakt-1-42.md), [136](136-syntakt-peer-cpu.md), [146](146-syntakt-os-upgrade-receiver.md).

## Result

- The limit binds the **stored** (compressed) container, and MAIN is already stored compressed (aPLib/ELZ) by patchkit. There is no "pack it" step left on MAIN. **[D]**
- Full emulator set: container 2,129,312 bytes, 32,672 over `container_max` (2,096,640). Even `core/runtime` alone (with its required `core/expansion` and `core/platform`) is 2,116,560: 19,920 over. So no useful runtime image fits as things are. **[D]**
- The runtime object is the whole cost. Everything else is under 13 KB stored. Code-cave reuse does not help (section 5).
- Biggest lever that needs no change to the runtime: section 7 (the peer CPU image, 383,760 bytes) is stored raw and would pack to 264,194 (-119,566), but MAIN streams it to the peer unpacked, so a MAIN patch (a depack step in the peer thread) is needed **[O]**.

## 1. The container (stored sizes) **[D]**

`patchkit inspect firmware/Syntakt_OS1.42.syx`, section table of the ELE3 container (`[container] main=3, cf2=7, fpga=1` in `devices/syntakt.toml`). Stored size includes the 8-byte stream header of a packed section.

| id | role | decoded | stored | codec |
| --- | --- | --- | --- | --- |
| 5 | META | 15 | 15 | raw |
| 2 | bootstrap | 30,782 | 15,408 | aPLib |
| 1 | FPGA bitstream | 149,516 | 49,252 | aPLib |
| 3 | MAIN | 3,442,576 | **1,442,812** | aPLib |
| 4 | updater | 32,768 | 32,776 | raw (+8 header) |
| 6 | peer stage-1 loader | 1,744 | 1,744 | raw |
| 7 | peer ColdFire program (cf2) | 383,760 | **383,760** | raw |
| 8 | shared with DT2/DN2 | 159,948 | 103,416 | aPLib |

Sum of stored 2,029,183; header, section table and alignment make 2,029,392 (the length word; finding 70), 2,029,486 with the preamble. Stored is `packages/patchkit/src/syx.rs:312` `store_for_section`: ids 2, 3, 7 and 8 are packed by `aplib::pack_section`, 4 gets a header, 5 is raw. Section 1 and 6 are not in that match: they are never replaced, so their stored bytes are kept verbatim (`firmware.rs` header comment; `replace` refuses the read-only ids `[1, 2, 4, 6, 7, 8]`).

The emulator loader's "ELZ output limit" (`packages/emulator/loader/src/lib.rs:16`, 64 MiB default) is a host sanity bound, not a device limit.

## 2. What patchkit writes back **[D]**

- `Firmware::replace` (`firmware.rs:89`) packs the new MAIN with `aplib::pack_section` (hash chains, depth 24, nice 96, optimal parse over the format's bit costs; `aplib.rs:15`). It is never stored raw.
- That packer already beats the vendor's: MAIN with only `core/expansion` (80 bytes changed) stores at 1,414,304 against 1,442,812 stock (-28,508, -2.0%; plan `out/syntakt/patched/plan.json` `changed_sections`). `patchkit rebuild` of the stock file reproduces it byte for byte because untouched sections keep their stored bytes. The container of that image is 2,000,880, which is the headroom today: 95,760 bytes, not the 67 KB of the stock file.
- Stronger search, measured on the stock MAIN with the Python twin `tools/firmware/aplibpack.py`: depth 24 / nice 96 gives 1,414,181 (equals patchkit's within 0.01%). A run at depth 256 / nice 512 (about 10 times the search) did not finish in minutes in pure Python and was stopped; no gain from deeper search is measured **[O]**, and the 32 s depth-24 pass sits within 0.01% of the Rust packer, so the parse is near what the format allows.
- The codec is the limit: the runtime is Rust code (rustc_codegen_gcc), stored at 0.54 of raw (+115,680 stored for 215,583 non-bss bytes, see 4).

## 3. Does the target accept it? **[D]** from [146] and [01]

- The stage holds the container as received: 101 data bytes per message, 2 MiB at `0x403d10d0` (finding 146 section 4). It holds the **compressed** container, so the limit is on the stored size. Nothing unpacked is staged there.
- The bootstrap unpacks per section: it finds section 3 in the table, copies the stored stream to `0x40400000` and depacks to `0x40000400` (`0x80000432`, finding 01 "Receive path"). The only unpacked limit is MAIN: `main_staged_max = 0x3ffc00`. Patched MAIN is 3,680,524 bytes (full set), under it. The depacker needs no header flag: sections are told apart by id, and the packed ones start with `[u32 stream length][u32 byte sum]`.
- So a compressed patched section is accepted (stock images are compressed), and the same codec is what the checks use. The receiver's own writer (`FUN_4011aad4`) programs `L` bytes from `0x80000`, `L` taken from the image header; DT2/DN2 do the same.
- The bootstrap's own receive path (STARTUP MENU, MIDI DIN) has "no size limit" on DT2 (finding 01), so its stage is not the 2 MiB of the OS-upgrade receiver. Its Syntakt stage size and the key to enter it are **[O]** (finding 146 section 6). It would still be bound by the NOR record at `0x300000` (`0x80000 + 0x280000`).
- DT2 and DN2: the same rule (MAIN packed by patchkit, same `container_max`). Their patched images fit with room because their stock containers are smaller: with the `device` set (`core/runtime` included) DT2 1.17 is 1,594,448 (stock MAIN 1,147,584, section 7 184,856 packed) and DN2 1.12 is 2,006,096 (section 7 602,076 packed). Syntakt is the large one: raw section 7 plus a 49 KB FPGA section.

## 4. What the patch adds **[D]**

Container size, `patchkit apply --modules ...` (raised-limit scratch port for the oversize ones). Base is `core/expansion` alone: 2,000,880.

| step | container | delta |
| --- | --- | --- |
| core/expansion (installer, 54 bytes in the flash cave) | 2,000,880 | |
| + core/platform + core/runtime | 2,116,560 | **+115,680** |
| + core/health | 2,117,120 | +560 |
| + core/input | 2,116,976 | +416 |
| + core/ui | 2,120,544 | +3,984 |
| + core/ui + core/digikit-menu | 2,128,432 | +7,888 |
| the emulator set | 2,129,312 | +128,432 |

(Rows add by `requires`; health and input are measured on top of the runtime.) Placed objects (plan of the full set): runtime 921,536 bytes in `cf.expansion` of which 705,703 are bss (arena 524,288, staging 65,536, upload buffer 36,896), so the image carries **215,583** (text 184,276, data 23,675, rodata 7,632); platform 192; digikit-menu 26,720 raw (7.9 KB stored); ui 6,280 raw; health 800; input 552. MAIN grows from 3,442,576 to 3,680,524.

Inside the runtime text (by Rust module, approximate; v0 mangling with generics inlined, 73 KB of it is unattributed): loader 43 KB, storage 20 KB, files 16 KB, sha256 7 KB, store commands 6.5 KB, SDK imports 6 KB, `dkrt_sdk` crate 27 KB. The services `machines`, `fx`, `samples` and `lfo` are linked into the same object; `docs/plans/runtime-and-services.md` section 3.2 counts about 4,000 of the runtime's 14,000 lines in them (about 29%, so about 60 KB raw and 33 KB stored **[O]**, not measured). The Syntakt has `dsp = "none"` and `sample_pool = "none"`, so the DSP rows, FX pages and sample pool paths in them have nothing to serve there; the runtime is one image for all devices by design (ARCHITECTURE.md R3a), so it still carries them.

What must be in the image (hooks run before the card is read): the installer (`core/expansion`, 54 bytes), the three hook trampolines of `core/platform` (`main_os_task`, UI loop, MIDI rx; 192 bytes), and the code that reads the card store and loads the rest. Today the last one is the runtime (L2: loader 43 KB, storage 20 KB, files 16 KB, sha256 7 KB, store/module commands, about 120 KB raw). The architecture does **not** yet load core services from the card: ARCHITECTURE.md "Today and target" says services are linked into the runtime and `.dks` loading is R12 (not built; plan `runtime-and-services.md` sections 3 and 5). Content modules (`.dkm`) are loaded from the card already; the UI (`core/ui`, `core/digikit-menu`, `core/health`, `core/input`) are patched-in modules and could move to `.dkm`/`.dks` only after R12; they are 12 KB stored in total.

## 5. Other space **[D]**

- `cf_flash_cave` is 2,256 bytes (`0x40339730..0x4033a000`); the expansion loader uses 54 of them (plan `regions`: 56 of 2,256). `cf_expansion` is RAM above the image (plan: `0x478c0000`, 3,342,336 bytes) and holds bss and all placed objects: code placed there is copied by the installer from a segment chain that MAIN carries at its end (`0x40348b90`, appended). The patch appends; only the 54 bytes and the hook words sit in stock bytes.
- Caves do not reduce the budget. The limit is the stored size: whether the bytes sit in a cave or at the end, they are in the packed stream. A cave of zeros is nearly free to store, but it is only 2 KB.
- Dead stock code that the patch could overwrite would save its packed size. Candidates read in finding 146: the self-test and updater screen (`FUN_40080646`, `[0x40080646, 0x400819f6)` is 6.1 KB raw, about 3 KB stored) and the factory shell. Not worth the risk for the gain **[O]**.
- Other containers sections: 4 (updater, 32,776) is stored raw and run by the bootstrap; its pack ratio is untested; sections 1, 2, 4, 6, 7 and 8 are read-only for patchkit and are read by the bootstrap or by MAIN's peer thread. Section 8 (103,416 stored, "same as DT2/DN2") has unknown use on this device **[O]**: dropping it would save 103 KB but nothing says it is unused.

## Routes

| Route | Saves (stored) | Needs | Risk |
| --- | --- | --- | --- |
| Pack section 7 | about 119,566 (264,194 stored) | MAIN's peer thread (`0x40082c04`, finding 136) must depack into the id-7 buffer at `0x4f84f2c1`; locate or add a depacker in MAIN; patchkit stores section 7 packed and lifts its read-only mark; peer boot is never run on hardware yet | The peer boots from this stream at every start: an error is a dead sound engine. Recoverable (reflash stock) but needs the bootstrap key **[O]**. |
| Smaller set / strip services from the runtime for Syntakt | about 33 KB for machines, fx, samples, lfo **[O]** | Cargo features per capability, or R12 `.dks` | The runtime plus platform is 19,920 over; the cut of about 33 KB leaves about 13 KB: a runtime-only image would fit, not the full set |
| Drop all of ui, digikit-menu, health, input | about 13 KB | Syntakt `device` set without them | Fits nothing alone (still 19,920 over) |
| Load core code from the card (R12) | the runtime stays (about 120 KB raw L2) | R12 | Not built |
| Caves | about 0 | | None |
| A bigger stage or the bootstrap's own receiver | up to NOR `0x280000` | Read the Syntakt bootstrap **[O]** | Needs the DIN route |

## Recommendation

1. Put the section 7 pack first: it alone gives 119 KB, enough for the whole emulator set (2,129,312 - 119,566 = 2,009,746, headroom 86,894) and for a device set with USB bulk. It is the only route measured to be big enough. Confidence in the saving: high (patchkit's packer on the stock section, 264,194 bytes, round trip not run). Confidence the peer thread can take a packed stream: medium-low until MAIN's reader is read (the stream starts at `0xAA | length | payload` in a buffer sized `0x5fffb`; a depack call between read and DMA). Effort: 1 to 2 days (static read of the peer thread, a small patched-in depack or a call of MAIN's own depacker if it has one, emulator pass with the mailbox responder).
2. Do a runtime feature cut for `dsp = "none"` devices in parallel: about 33 KB **[O]**, 1 day to measure which crates are inlined where. It makes a minimal Syntakt image (platform, runtime, installer) fit without touching the peer.
3. Do not count on caves or a better parse (2% at most).
4. Until one of 1 or 2 lands, keep `container_max` as is: patchkit already refuses these images (`container is 2129312 bytes, over the 2096640-byte limit`), and no Syntakt `device` set exists.

# Memory layout options for the runtime: firmware heap, DDR, and the DT2 bss

Question: is the digikit runtime in the right memory? Today the resident object, the system package block (`PACKAGE_BYTES`), `ARENA` (512 KiB) and `STAGE` (128 KiB) are static bss that patchkit places in `cf.expansion` (DT2 0x47e8b000-0x47fe0000, 1,396,736 B, 51,272 B free: [161](161-runtime-ram-budget.md)). Static reads of DT2 1.17 and DN2 1.12 (main OS sections), plus the register-and-memory content of existing ready snapshots. Section 6 adds the emulator measurements (stock firmware, ColdFire only, bounded runs); sections 1 to 5 are the static reading. Marks: **[D]** measured or read once here, **[O]** open, **[C]** corrects. Nothing is marked **[V]**: a second agent has not yet checked the bytes. Addresses are DT2 1.17 and DN2 1.12 unless a row says 1.16.

## 1. The firmware heap

| Fact | DT2 1.17 | DN2 1.12 | Evidence | Mark |
| --- | --- | --- | --- | --- |
| Allocator (operator new) | `0x4011e954`, thunk `0x4011ebd0` (4,257 call sites; a second thunk `0x4011ebd6`, 32) | `0x401202c8`, thunk `0x40120544` (3,876 sites) | `callers`, `edges` table | [D] |
| Free | `0x4011eb5a`, thunk `0x4011ebdc` (40 sites) | `0x401204ce` (live count `0x4029f0f4`) **[C]** (an earlier draft said "same code") | `fw callers 0x4011eb5a`; byte check | [D] |
| Hazards | `alloc(0)` executes `illegal` (`0x4011e9f2`): never pass 0. `free` executes `illegal` on a pointer outside `base..base+0x1fffff0` or not 16-byte aligned. | same | byte check | [D] |
| Descriptor | `0x402b45ac`: `{init 1, base 0x44f39c40, bitmap 0x44dc8654, free-list heads 0x46f39c40, order 0x15, blocks 0x200000, live count}` | `0x4029f0dc`: base `0x4464bbf0`, bitmap `0x445a2e40`, heads `0x4664bbf0` | words at the descriptor in `section_3_MAIN_OS.bin` (file offset `0x2b41ac` for DT2, base `0x40000400`) | [D] |
| Geometry | buddy, 16 B blocks, 2^21 blocks = 32 MiB, no per-block header | same | the allocator reads sizes from a bitmap (`0x44dc8654 + idx/8`); free lists are linked through the first 16 bytes of a free block (`+4` prev, `+8` next) | [D] |
| Init | lazy: the first call tests the descriptor's init word under the heap mutex `0x44e08654` | same | `0x4011e954` first lines | [D] |
| Failure | returns NULL (index -1 maps to 0 in `0x4011e7a8`); free of a bad pointer executes `illegal` | same | disassembly of `0x4011e7a8`, `0x4011eb5a` | [D] |
| Live count | descriptor word `+0x18` (`0x402b45c4`): +1 per alloc, -1 per free | `0x4029f0f4` | decompilation | [D] |

The heap is a fixed 32 MiB array inside the firmware bss (not a `malloc` arena above `_end`: finding 01). The runtime already reaches it: the resident table's `dk_fw_alloc` / `dk_fw_free` (`platform::fw_alloc`, `resident/imports.rs:82`), core/ui's `fw_new`, and `usb-fast` (it takes a 1 MiB staging buffer, then 256 KiB: `usb-fast.c:330`).

### How full it gets [D from snapshot bytes; peak [O]]
`tools/emulator/snapread.py` reads the descriptor and the free-list heads out of a snapshot; a walk of the lists gives free and used bytes (script in the PR text; it is 25 lines over `Snapshot.u32`).

| Snapshot | State | Live allocs | Used | Free blocks (largest) |
| --- | --- | --- | --- | --- |
| DT2 1.17 `dt2-audio-ready-cold-2026-10-20` | booted, idle | 14,686 | 5.2 MiB (16.2%) | 16 MiB, 8 MiB, 2 MiB, 512 KiB, 256 KiB (26.8 MiB free) |
| DN2 1.12 `dn2-audio-ready-cold-2026-10-20` | booted, idle | 14,846 | 2.6 MiB (8.2%) | 16 MiB, 8 MiB, 4 MiB, 1 MiB (29.4 MiB free) |
| DT2 1.16 `dt2-1.16-drive3/loaded.snap` (reference) | card project loaded | 14,957 | 5.2 MiB (16.2%) | same shape as 1.17 |
| DT2 1.16 `dt2-1.16-card/boot60M..boot400M` | stock boot, early | 1,322 to 1,461 | 0.4% at 60M, **50.4% at 120M**, 0.4% at 200M | at 120M one 16 MiB block is live |

Reading: at rest the firmware pins about 5 MiB (DT2) in small blocks that sit in one 16 MiB half, and the other half stays whole. The firmware's big allocations are transient and are sized by the project: `ProjectCopy`, `ProjectCache` and the `Digisharc::projectStorage_v1..v5` conversions allocate 14,521,864 B on DT2 (12,890,120 on DN2), so each takes a 16 MiB buddy block; `Digitakt::projectStorage_v16` takes 3.6 MB (a 4 MiB block). The boot120M snapshot catches one such 16 MiB block live during boot. Two 16 MiB blocks cannot coexist with the 5 MiB of resident small blocks, so the firmware's own peak is one 16 MiB block plus at most about 10 MiB of others (a **bound by arithmetic, not a measured peak [O]**). Sizes below come from the call sites whose size is pushed as a constant before `jsr` (110 of 4,321 sites resolve; the rest are small or computed).

Largest DT2 call sites by size (bytes, caller): 14,521,864 `ProjectCopy` and the project loaders; 3,615,236 / 3,563,012 `projectStorage_v16` conversions; 2,097,152 and 1,048,576 `FUN_400caff0` (console_task) and `FUN_400cd0d8`; 1,900,544 / 1,048,576 `FUN_4013155e`; 533,540 `ObAsyncCommInterface`; 524,288 `FUN_40199406`; 451,528 `SoundPool` / `Project`; 262,200 x3 `FUN_4014d530/d660/db1e`; 131,360 `FileOutputStream`; 131,072 / 65,536 `FUN_40154112` (the sample loader). **[D]**

Consequence: a pinned 1 MiB runtime block is cheap at the buddy level if it is taken at boot from the smallest fitting free block (it comes out of the already fragmented half) and not freed. It leaves a firmware free total of about 25.8 MiB at rest and does not break the intact 16 MiB half. What is **[O]**: the heap state at the exact `dkrt_boot` instruction (the boot hook runs from the main-OS task just before the MainScreenView constructor, `boot.rs:3`), the firmware's real peak during a project load on a full card, and whether DT2 1.17 keeps the boot120M peak.

## 2. When each digikit buffer is first needed

| Buffer | Bytes | First use | Can come from the heap after boot? | What it needs |
| --- | --- | --- | --- | --- |
| Resident text, data, SDK_BUF, IO_TASK stack, SETTINGS, log, state, tick | about 373,772 (resident object 1,225,740 minus the four big ones, section 5) | reset-path loader copies the object and zeroes its bss; hooks `jmp` into it | No: the hooks and the recovery path must not depend on an allocation | stay static |
| `DKRT_PKG` (system package) | 327,680 | `Stage1::load_package` in `boot::run`, before `level::decide`; code executes from it | Yes, at the start of `boot::run`, never freed | a base pointer instead of `addr_of_mut!(DKRT_PKG)` (`state.rs:51`); the placer relocates the image where it lies, so any 16-byte aligned block works; failure gives the existing core-only level |
| `DKRT_STAGE` | 131,072 | the same stage-1 stream (`boot_env.rs:79`), then store scans, `.dkm` loads, card check/write (`storage/store.rs:27`, `card.rs:100`) | Yes, but it is on the recovery path (card write sends from it) | claim at boot with the package; if the claim fails keep recovery impossible, so keep it static (option B) |
| `DKRT_ARENA` | 524,288 | the first module load in the boot loop (`arena::init` in boot, `arena.rs:28`), then `dk_alloc` at run time | Yes, at boot | `arena::init(base, len)` takes the pointer (the walk already uses `s.arena.lo/hi`); `ARENA_BYTES` stays the contract (abi.toml `arena_bytes`) |
| `DKRT_UPLOAD_BUF` | 36,896 | the first upload command (`transport.rs:192`) | Yes, but also the recovery path | like STAGE |

The seam is small: one owner (a `RuntimeMemory` noun with `claim` at boot and a pointer cell `DKRT_MEM` that host tools peek) holds the `fw_alloc` call and the four pointers. Readers of the static names today: `DKRT_ARENA` 8 files, `DKRT_PKG` 6, `DKRT_STAGE` 10, `DKRT_UPLOAD_BUF` 4, among them `tools/patchkit/pk_dkrt.py`, `tests/regression/runtime/synth.ts` and `memaudit-suite.ts`, which read the symbols. **[O]** the full reader list; the fake platform maps the same names (`fake_platform/address_map.rs`).

Safety of running code from heap memory: the firmware runs from DDR under ACR0 `0x40000000-0x47ffffff` copyback, not write-protected (finding 158 G1), and the heap lies inside that range, as does `cf.expansion`. The cache and DMA rules do not change (the runtime flushes both caches after relocation today, `ARCHITECTURE.md` stage 1). Alignment: blocks are aligned to their size relative to the heap base `0x44f39c40` (64-byte aligned), so the 16-byte `align(16)` of the statics holds; `usb-fast` over-allocates by 16 and aligns, a pattern a larger DMA alignment can reuse. **[D] reasoning, [O] hardware.**

## 3. SHARC DDR from the ColdFire

**Verdict: no window found. [O]** Not provable statically: only a write-only 16-bit stream at `0x8c000000` was found, and other ACR sets were not decoded. The text below reads as "no window known", not as a fact. The finding-100 numbers (sample pool at `0x8422b9c8`, ColdFire cap `0x19000000` at `0x40153af0`) are SHARC addresses and a pool offset limit, not a ColdFire mapping. What the ColdFire has:

- DSPI2 frame link (eDMA channels 28 and 29, finding 04): per block, windows into the reserved `_dl_area` in L2 (512 KiB DT2) written by DSP code in the block tail; the stock SDRAM tables "only the DSP addresses" (finding 158 section 5). About 171 words per block at 1500 blocks/s is under 0.5 MB/s, one way.
- FlexBus `0x8c000000` link port 0: the stock sample path (finding 04, "Sample data crosses FlexBus"). A write-only byte stream: per word a handshake, then 8 halfword writes (two per byte), 4,100 bytes per page, a 100 us sleep per page. The sleep alone caps it near 41 MB/s; the real rate is **[O]**. No read-back.

So, as far as read here, nothing the ColdFire executes or reads can live in DDR **[O]**. Data it only streams out already goes there (samples). Candidate moves: none for STAGE, the upload buffer or package tables (the ColdFire reads them back). Code cannot execute there at all.

## 4. DT2 bss is 24.5 MB (23.4 MiB) larger than DN2's

bss is `0x40312000-0x47e28470` on DT2 (129,066,096 B) against `0x402fd000-0x466b84d0` on DN2 (104,576,208 B): a difference of **24,489,888 B**. The "20 MiB" is 23.4 MiB. Method: `refscan` over the code, absolute references into bss only (floats and immediates to data registers dropped), size of an object = distance to the next referenced address, then matched DT2 to DN2 by function hash (`func_hash.h_loose`) and cross-checked against zero and non-zero pages of the ready snapshots. Sizes are therefore upper bounds for objects accessed through pointers.

| Range (DT2) | Bytes | What | DN2 | Touched at idle | Mark |
| --- | --- | --- | --- | --- | --- |
| `0x46f39c40-0x47e28470` after the heap | 15,657,008 | sample loader state: free-list heads, a 14,745,600 B block `0x46f63ed0` cleared once by `FUN_4015c2b0` (called from `FUN_4002cd6a`; 450 x 32 KiB, matching the loader's 0x8000-byte read chunk, finding 04), a 262,144 B block `0x47d73ed0`, tables `0x46f39ca0` (82 KB), `0x46f4ded0`, `0x46f58ed0` (45 KB each) | none (DN2's bss ends at the DMA arena) | 392 of 3,824 pages, one 4 KiB page per 32 KiB | [D]; role of the block [O] |
| `0x4067d8c4` | 2,899,968 | sample loader records and key/name tables (finding 109 tables `0x405b1368..0x405bc768`, `0x405a0f64`) | no hash match | n/a | [D] |
| three `Project` objects | 3 x 14,521,864 = 43,565,592 | `0x4099d698` (current project), `ProjectCache` slots A `0x4317b694` and B `0x43f54ca4` **[C]** (the first draft was 4 higher) | 3 x 12,890,120 = 38,670,360 | current and A are 100% touched; **B 0.1% touched** | [D]; +4,895,232 B on DT2 |
| `0x41794840` | about 17.4 MiB | `Brain` object | no match | 99.9% | [D] |
| `0x42949348` | 8,388,608 | `FUN_400ceb6c` | same size at `0x42442414` | 0.0% touched | [D]; shared with DN2 |
| heap `0x44f39c40-0x46f39c40` | 33,554,432 | the buddy arena above | same size | 15.7% | [D] |

15,657,008 + 2,899,968 + 4,895,232 = 23,452,208 B, 95.8% of the difference; the remaining 1.04 MB is smaller structures (the pattern and project storage differ by 0.8 MB per copy: `projectStorage_v16` 3,615,236 against DN2 v14 2,782,228).

**What is unused.** No range is proven unused. At idle three ranges are almost untouched: `ProjectCache` slot B (13.85 MiB; `FUN_400f4e08` picks B when A is busy, so it is a double buffer for a feature, callers `FUN_400f4e82` and `FUN_400f4f1c`), the 8 MiB object at `0x42949348`, and 90% of the 14 MiB sample-loader block. They belong to firmware features (project cache, loader staging) that a card with samples or a project switch will use. Taking any of them needs a runtime proof that the feature is idle, which this study does not have; the heap is the sanctioned shared pool. I do not recommend carving them. The unreferenced 31 KiB `0x47e28470-0x47e30000` stays as in finding 01.

## 5. Recommendation

Layout table (DT2 sizes; bytes freed in `cf.expansion`):

| Buffer | Today | Proposed | Freed | Risk | Owner |
| --- | --- | --- | --- | --- | --- |
| Resident code, data, tasks, SETTINGS, log, STATE | static | static | 0 | none | resident core |
| `DKRT_STAGE` 131,072 + `DKRT_UPLOAD_BUF` 36,896 | static | **static** (recovery and card write path) | 0 | none | resident core |
| `DKRT_PKG` 327,680 | static | `fw_alloc` at the start of `boot::run`, never freed; failure falls to the core-only level | 327,680 | low | resident core (`RuntimeMemory`) |
| `DKRT_ARENA` 524,288 | static | `fw_alloc` at boot (same call), same size; `arena::init(base, len)` | 524,288 | low; a refusal to start modules on failure | resident core |
| Boot, recovery, resident stubs, hook tails | static | static | n/a | n/a | n/a |

**Option B (recommended): move ARENA and PKG, 851,968 B.** Both are needed only after the boot has an allocator, nothing in recovery depends on them, and a failed claim degrades to the level that already exists (core-only). DT2 free in `cf.expansion` goes from 51,272 to **903,240 B** (65% of the region). It is one allocation of 851,968 B (a 1 MiB buddy block; two allocations of 512 KiB each also work) that the firmware sees as about 3% of the heap.

**Option A: also move STAGE and UPLOAD_BUF**, 1,019,936 B in one 1 MiB block (28,640 B of slack): free becomes 1,071,208 B. It puts recovery (a card write sends from STAGE) behind an allocation; do it only with a static fallback buffer, which gives the bytes back. Not recommended before B is proven on a device.

**Not recommended:** heap-allocating per upload or per load (fragmentation and a runtime failure on the user's path), DDR (section 3), carving firmware bss (section 4), and executing from anywhere but ACR0.

Prerequisites before code: (1) one bounded device measurement of the heap at the `dkrt_boot` instruction on each device (`dk:dev` with the health module, or the watch on the descriptor word `0x402b45c4`): this study has only post-boot snapshots; (2) a project-load peak on DT2 with a full card (the descriptor's live count and the free lists at the 16 MiB transient); (3) the reader list for the four statics (patchkit `pk_dkrt.py`, the memaudit suite, fake platform); (4) the device files carry the choice as a capability (code branches on `[capabilities]`, never on a device name), so DN2 can use the same path (30.8 MiB free at rest) and one code path serves both. Cut 1 of finding 161 (per-device arena size) still applies on top: with a heap allocation the arena can be sized from the selection's `needs` at boot (a typical selection is under 90 KB) and frees up to 430 KB more, at the cost of `dk_alloc` headroom for modules.

## Reproduce
```
uv run python -m tools.coldfire.fw batch - -i dt2-1.17        # callers 0x4011ebd0; decomp 0x4011e954; decomp 0x4011eb5a; disasm 0x4011e7a8
uv run python -m tools.emulator.snapread SNAP read 0x402b45ac 0x60   # DT2 1.17 descriptor (DN2 1.12: 0x4029f0dc; DT2 1.16: 0x402b406c)
uv run python -m tools.coldfire.refscan out/sections/dt2-1.17/section_3_MAIN_OS.bin --base 0x40000400 --range 0x40312000 0x48000000 --scan-end 0x402e0000 --json OUT.json
```
The free-list walk: read `base`, `heads` and `order` at descriptor `+4`, `+0xc`, `+0x10`; for each order take `heads[order]` and follow word `+8` of the block at `base + 16*idx` until -1; sum `count x (16 << order)`.

## 6. Measured heap and the buffer readers

Method **[D, one run each]**: stock firmware (no digikit objects), `digi-emud`, cold boot, ColdFire only (no DSP), ready snapshots for the load. Boot point: a `bra.s .` (`0x60fe`) poked over the first instruction of the hook site `cf.rtos.site.main_os_task` (DT2 `0x400337ba`, DN2 `0x4002ed34`, where `dkrt_boot` runs); the run steps until the pc sits there, then the free lists are walked with `mem.cf.peek` (descriptor `+4` base, `+0xc` heads, `+0x10` order, `+0x18` live; list links at block `+8`) and the original word is restored. Throwaway scripts, not committed. The descriptors were re-checked on both images (`0x402b45ac`, `0x4029f0dc`). Sizes are bytes per order, count in brackets.

| Point | Live | Free | Free blocks |
| --- | --- | --- | --- |
| DT2 1.17 at the hook (302 M instructions) | 1,461 | 33,168,960 (31.6 MiB) | 16 MiB (1), 8 MiB (1), 4 MiB (1), 2 MiB (1), 1 MiB (1), 512 KiB (1), 128 KiB (1), 4 KiB (1), 2 KiB (1), 1 KiB (1), 512 B (1), 64 B (1) |
| DT2, 1 M instructions later | 1,836 | 32,630,304 | 16 MiB still whole |
| DT2, 20 M later (minimum over 60 M: 31,072,688) | 11,503 | 31,072,752 | 16 MiB, 8 MiB, 4 MiB, 1 MiB, 512 KiB, 128 KiB, 8 KiB, 256 B, 64 B x3, 16 B x3 (no 2 MiB) |
| DN2 1.12 at the hook (300 M) | 1,697 | 33,163,024 | 16 MiB, 8 MiB, 4 MiB, 2 MiB, 1 MiB, 512 KiB, 128 KiB, 1 KiB, 512 B, 256 B, 16 B |
| DN2, 20 M later (minimum 31,066,992) | 11,737 | 31,067,056 | 16 MiB, 8 MiB, 4 MiB, 1 MiB, 512 KiB, 128 KiB, 2 KiB, 256 B, 64 B, 16 B x3 |

- **The heap is already initialised at our hook:** the init word (`0x402b45ac` on DT2, `0x4029f0dc` on DN2) is 1 and 1,461 / 1,697 blocks are live when the main-OS task starts, so the first firmware allocation ran in an earlier task (the mutex `0x44e08654` was taken and released before). A `fw_alloc` from `dkrt_boot` does not initialise the heap and takes a free heap. **[D]** The patched image runs the same code after the reset-path loader, so the state should match; it is not measured on a patched image **[O]**.
- Within 20 M instructions of the hook the firmware makes about 10,000 small allocations and leaves 31.07 MiB free with the 16 MiB half whole (the largest block never dropped below 16 MiB in 300 samples of 200 k instructions, both devices). **[D]**
- **Project load** (panel script `load_project` of `tools/coldfire/panel_script.py`: SAVE PROJECT AS slot 001, then LOAD PROJECT slot 001, ready snapshots `dt2-117-ready` and `dn2-112-ready`, sampled every 2 M instructions, ColdFire only): DT2 live 14,644 to 24,395, minimum free 27,694,720 (26.4 MiB), end 28,115,872. DN2 live 14,877 to 25,518, minimum free 30,289,728, end 30,736,448. **The largest free block stayed 16 MiB in every sample on both devices: no 16 MiB request was seen.** At the DT2 minimum there were 204 free 32 B blocks and no 1 MiB block (a 2 MiB block existed); at the DN2 minimum a 4 MiB block and no 1 MiB block. Free is 99.5% of the bytes the idle state shows; the transient is about 0.4 MiB. **[D]** This contradicts the section 1 reading that each project load takes a 16 MiB buddy block **[C]**: those constants are the sizes of the static `Project` objects. A block that lives under 2 M instructions would be missed; a 14.5 MB copy takes at least 3.6 M, so a project copy would be seen.
- **Not measured [O]:** a full card with samples (the sample loader allocates 128 KiB and 64 KiB blocks per sample, `FUN_40154112`; the card of the ready snapshot has none). The run used one project of the empty card, so the firmware's largest request during a load with samples is open.
- **1 MiB claim at boot, simulated on the lists read above:** at the hook both devices hold a free 1 MiB block (DT2 and DN2 each have one at orders 1 MiB), so the claim takes it exactly and leaves 16 MiB, 8 MiB, 4 MiB, 2 MiB untouched (DT2 free 32.1 MiB, DN2 32.1 MiB). The load samples above never needed a block over 16 MiB, so a 16 MiB request (the largest possible, one half of the 32 MiB heap) is still formable after the claim in every sample as long as the 16 MiB half is not touched, which the smallest-fitting rule guarantees whenever any smaller 1 MiB-or-larger block is free; if no block between 1 MiB and 8 MiB is free the claim would split the 8 MiB block, never the 16 MiB. **[D] on the sampled states.** A 2 MiB claim in the same place also works. The 851,968 B of option B fit in one 1 MiB block.
- Option B's allocation must never pass 0 and never free a pointer not returned by the allocator (both execute `illegal`, see section 1).

### Readers of `DKRT_ARENA`, `DKRT_PKG`, `DKRT_STAGE`, `DKRT_UPLOAD_BUF`

"Link" means the address is a link-time symbol or `addr_of!` of a static; "pointer" means the reader could take a base pointer set at boot. Counts: ARENA 12 references in 9 files, PKG 4 in 3, STAGE 11 in 9, UPLOAD_BUF 3 in 3 (plus doc and comment mentions). All are fixed-address today.

| File:line | Buffer | Use | Fixed or pointer |
| --- | --- | --- | --- |
| `runtime/core/src/rs/src/state.rs:29,32,34` | ARENA, PKG, STAGE | the statics (`#[no_mangle]`, bss in the resident object) | link (the owner to replace with `RuntimeMemory`) |
| `runtime/core/src/rs/src/state.rs:51` | PKG | `package_block()`: base and length for stage 1 | pointer-capable (returns a `DevAddr`; one function) |
| `runtime/core/src/rs/src/arena.rs:8,30` | ARENA | `arena::init` takes `DevAddr::of_ptr(addr_of_mut!(DKRT_ARENA))` | pointer-capable (`init(base, len)`; the walk uses `s.arena.lo/hi`) |
| `runtime/core/src/rs/src/resident/arena.rs:22` | ARENA | facade `arena::base()` | link; reads the static, could read the stored base |
| `runtime/core/src/rs/src/resident/tests/parity.rs:75` | ARENA | test: facade base equals the static | link (test follows the owner) |
| `runtime/core/src/rs/src/boot_env.rs:9,79` | STAGE | stage-1 stream chunk | link; pointer-capable if STAGE moves (option A only) |
| `runtime/core/src/rs/src/storage/store.rs:8,27` | STAGE | `stage()` accessor for store scans, `.dkm` loads | link, one accessor |
| `runtime/core/src/rs/src/storage/card.rs:24,100,390` | STAGE | card check reads, `block_write` source (recovery path) | link; three sites, two accessors |
| `runtime/core/src/rs/src/transport.rs:46,192` | UPLOAD_BUF | the static and its accessor; `storage/lock.rs:17` names offsets in it | link, one accessor |
| `runtime/core/src/rs/src/fake_platform/address_map.rs:8,59,66` | ARENA, PKG | host fake maps the statics to device addresses `ARENA_DEV_BASE`, `PACKAGE_DEV_BASE` | link (host fake; a pointer would be set by the fake's `claim`) |
| `tools/patchkit/pk_dkrt.py:264,301-305,384,395` | ARENA, PKG, STAGE | symbols `rt[...]` of the run plan; write-guard allow list `(arena, arena + ARENA_BYTES)` and package range; stage hole | link; a heap block needs the allow range from `DKRT_MEM` read at run time |
| `tools/patchkit/pk_cdemo.py:87,94` | ARENA, PKG | the same allow list for the C demo | link (same change) |
| `tools/patchkit/pk_dkrt_machine.py:169,178` | STAGE, UPLOAD_BUF | holes the placer must keep (`stage_bytes`, 36,896) | link (stay static in option B) |
| `tools/coldfire/digikit_health_proof.py:496` | STAGE | health proof reads stage | link (static in option B) |
| `tests/regression/runtime/synth.ts:139-146` | ARENA | plan symbol `DKRT_ARENA`: where synthesized modules sit | link; needs the stored base |
| `tests/regression/runtime/memaudit-suite.ts:118`, `capacity/capacity-helpers.ts:19` | ARENA | symbol lists for the memory audit | link; needs the stored base |
| `tests/regression/runtime/write-safety.ts:195,197` | STAGE, UPLOAD_BUF | holes for the write-safety check | link (static in option B) |
| `tests/regression/runtime/memaudit-kit.ts:131` | PKG | reads the package block from the core | pointer (the core publishes it) |
| `tests/patchkit/test_patchkit_dkrt_machine.py:111` | STAGE | fixture plan symbol | link |
| `runtime/core/module.toml:26`, `runtime/core/include/dkrt.h:35,39` | ARENA, STAGE | bss sizes reserved by patchkit; `DKRT_ARENA_BYTES`, `DKRT_STAGE_BYTES` contract constants | link-time reservation; sizes stay the ABI |

No assembly file references the four names (`src/cf/*.s` has none). Reading: for option B the runtime Rust needs three changes (`state.rs:51` result, `arena::init`, `resident/arena.rs:22`), the fake needs a claim, and the proof tools plus five test files need the stored base (one `DKRT_MEM` cell) instead of the symbol. STAGE and UPLOAD_BUF stay link-time, as proposed. **[D]**

## 7. Syntakt 1.42

Same questions as sections 1 and 6 on the Syntakt MAIN (`out/sections/st-1.42/section_3_MAIN_OS.bin`, base `0x40000400`), plus [138](138-syntakt-runtime-facts.md) (RAM map) and the `st-1.42` database. Marks: **[D]** read or measured once here, **[O]** open; nothing is **[V]**. **Verdict: the plan is safe on Syntakt for a 1 MiB block, with less slack than on DT2/DN2: the heap is 16 MiB, not 32 MiB, and the 16 MiB block does not exist.**

### Allocator **[D]**

| Fact | Syntakt 1.42 | Evidence |
| --- | --- | --- |
| Alloc | `FUN_401036d0` (thunks `0x4010394c`, 3,893 sites, and `0x40103952`; 27 direct sites) | `callers`; edges |
| Free | `FUN_401038d6` (thunk `0x40103958`, 2,803 sites; 35 direct) | `callers` |
| Design | the same buddy: 16 B blocks, bitmap of allocation starts, free lists linked through the first words of a free block, a mutex taken around list and bitmap work, lazy init by the descriptor's first word | decompilation, same shape as DT2 `0x4011e954` |
| Descriptor | `0x402d5324`: `{init 0, base 0x444e48c0, bitmap 0x44465004, heads 0x454e48c0, max order 0x14, blocks 0x100000, +0x18 live count}`; mutex `0x44485004` (bitmap end) | words in the image at `0x402d5324..0x402d533c` (init is 0 in the file, 1 at run time) |
| Geometry | **16 MiB** (2^20 blocks) at `0x444e48c0..0x454e48c0`, bitmap 128 KiB; DT2 is 32 MiB (order 21) **[C]** for any "same size" assumption | same bytes |
| Failure | request above 16 MiB or no block: index -1, `FUN_40103524` maps it to **NULL**; the live count is still incremented on that path (a counter quirk, no effect) | `FUN_40103524` returns 0 for index below 0 |
| alloc(0) | `halt_unimplemented` (illegal): never pass 0; sizes below 16 round up to 16 | decompilation |
| free | **free(NULL) is a no-op** (DT2 `free` has no such test in section 1); a pointer below base, above `base + 0xfffff0` or not 16-aligned executes illegal | decompilation |
| Init | lazy, but the heap is **already initialised at the hook** (init word 1, 2,941 live blocks, measured below) | run |

Writers of the descriptor: `refscan` and `xref` over the code find only the two functions above (init stores, live count `+1`/`-1`); the list and bitmap words sit in the bss and are reached through the descriptor pointers only. The literals of base, bitmap and heads appear once each, in the descriptor itself; the mutex literal only in the allocator and its list helpers. No heap walk or consistency check exists (no function reads the descriptor but these two). The reset path clears `0x4033a000..0x45566490` (138), which holds the heap and bitmap: a soft reset (`0x400058f4`) drops every block and re-runs the lazy init, and the runtime boot claims again, so nothing needs a free. **[D]**

### Neighbours **[D]**

Heap `0x444e48c0..0x454e48c0` and its heads array (at the heap end) lie below the bss end `0x45566490`. The DMA slots start at `0x45570000`, the eMMC bounce buffers at `0x4582f080`, the sample upload buffer at `0x4584f2c0`, the peer image buffer at `0x4784f2c1..0x478af2cb`, `cf.expansion` is `0x478c0000..0x47bf0000` and the 4 MiB ring `0x47c00000..0x48000000` (138). No overlap with any of them;. **[D]**

### Largest allocation sites **[D]**

Sites whose size is a constant pushed before the call (2,718 of 3,936 resolve; the 1,218 others are small or computed **[O]**). Buddy block is the size rounded up to a power of two (16 B units).

| Bytes | Block | Owner (function) | NULL check |
| --- | --- | --- | --- |
| 4,089,364 | 4 MiB | `projectStorage_v1` `make_shared` (`0x4019a7a2`) | yes |
| 4,089,348 (`0x3e6604`) | 4 MiB | the `Project` object: `FUN_401125c2`, `FUN_40080646`, `KitActiveSettingsChangedInfo` (`0x40089700`) | yes in `FUN_401125c2`; no test seen in the other two (**heuristic: no `tst`/`beq` after the call**) |
| 3,823,112 to 3,823,124 | 4 MiB | `ProjectCopy` (`0x400c1e54`, `0x400c1f0a`, `0x400c1ffa`), `projectStorage_v13` | no for ProjectCopy sites, yes for v13 (heuristic) |
| 3,630,612 to 3,822,612 | 4 MiB | `projectStorage_v2..v12` | yes |
| 1,310,720 | 2 MiB | `_Sp_counted_ptr<unsigned char*>` in `FUN_40112b0e` | no (heuristic) |
| 533,540 | 1 MiB | `ObAsyncCommInterface` (`0x401700d6`) | no (heuristic) |
| 524,288 | 512 KiB | `FUN_4019c160`, `FUN_40082334` (boot sample upload buffer) | no (heuristic) |
| 351,492 | 512 KiB | `Project*` (`0x4016e9c8`, `0x40083a16`), `SoundPool::vfunc_24` | no (heuristic) |
| 262,200 | 512 KiB | `FUN_4012cf78`, `FUN_4012d0a8`, `FUN_4012d566` | one of three |
| 141,756 | 256 KiB | `PatternAndKitCopy` | yes |
| 136,076 | 256 KiB | `FUN_40107a24`, `FUN_40016184` | mixed |
| 87,452 | 128 KiB | `MmcFs` (two sites) | no (heuristic) |
| 78,820 | 128 KiB | `ParameterUpdateCache` | no (heuristic) |
| 65,628 / 65,536 | 128 KiB / 64 KiB | `ObPluginCommunication`, the LZ4 stream coders | no (heuristic) |
| 32,912 | 64 KiB | LZ4 decompressor | no (heuristic) |

Of 38 sites at or above 64 KiB, 18 test D0 and 20 do not by this pattern; the failure of every large request here is NULL, so the firmware's own large allocations are not safe against an exhausted heap, and an exhausted heap would crash it, not degrade. The project-sized requests top out at 4 MiB (project-sized: 3.6 to 4.1 MB), against 14.5 MB on DT2 (no request above 4 MiB exists on Syntakt). **[D]**

### Measured heap **[D, one run]**

Same method as section 6 (stock firmware, ColdFire only with `--no-dsp`, cold boot, `bra .` poked over the first word of `cf.rtos.site.main_os_task` at `0x4000abd6`, free lists walked with `mem.cf.peek`, original word restored, then the free lists sampled every 2 M instructions to 28 s of wall time, 19,059 samples; throwaway script). The runs used: 2 of 2 (the first failed before stepping: the poke address was not word aligned, no instruction ran).

| Point | Live | Free | Free blocks |
| --- | --- | --- | --- |
| At the hook (290 M instructions) | 2,941 | 16,387,984 (15.6 MiB of 16) | 8 MiB, 4 MiB, 2 MiB, 1 MiB, 512 KiB, 128 KiB, 2 KiB, 1 KiB, 256 B, 128 B, 32 B x15, 16 B x3 |
| Minimum over all samples | 15,376 | 13,938,976 (13.3 MiB) | 8 MiB, 4 MiB, 1 MiB, 256 KiB, 32 KiB, 8 KiB, 4 KiB, small |
| Last sample (idle, main screen) | 15,375 | 13,939,104 | 8 MiB, 4 MiB, 1 MiB, 256 KiB, 32 KiB, 8 KiB, 4 KiB, 256 B, small |

- The largest free block was 8 MiB in every sample; the 16 MiB block never exists, because 0.37 MiB are live before the hook already (the lowest bytes of the single 16 MiB span are in use). **[D]**
- At rest the firmware pins about 2.8 MiB (17%) in 15,375 blocks.
- **1 MiB claim at the hook, simulated on the lists:** a 1 MiB block is free (exactly one), so the claim takes it and leaves 8 MiB, 4 MiB and 2 MiB whole; free would be 14.8 MiB. The 4 MiB block that the largest project-sized requests need is still formable, and so is the 8 MiB block. **16 MiB is not formable, before or after the claim**, and the firmware never asks for it (largest constant size 4,089,364). On the idle state later in boot the 1 MiB block is still there (it was not split) and the same holds. **[D] on the sampled states.** The 832 KiB block rounds to 1 MiB.
- **Project load [O]:** there is no Syntakt ready snapshot and the panel scripts of `panel_script.py` are DT2/DN2 flows, so no project load was run. Static bound: a project edit holds one `Project` (4 MiB block) and a `ProjectCopy` or `projectStorage_vN` conversion (another 4 MiB block) at the same time, so peak free needed is about 8 MiB for the two plus transients; after a claim 12.8 MiB are free at rest with an 8 MiB and a 4 MiB block and no second 4 MiB block, so two simultaneous 4 MiB requests would be satisfied only by splitting the 8 MiB block (formable) but a third would fail (arithmetic bound, not a measured peak). **[O]**
- The patched image runs the same code after the reset-path loader; the heap state at the hook with the digikit objects in place is not measured **[O]**.

### Verdict for Syntakt

The plan (one never-freed, guarded 1 MiB block for the module ARENA and system package, NULL falls back to core-only) is safe in the allocator's terms: alloc returns NULL on failure, no other writer touches the descriptor, the heap is initialised at the hook and a 1 MiB block is free there. The differences from DT2/DN2: the heap is half the size (16 MiB, the claim is 6% of it, not 3%); no 16 MiB block exists to preserve; the largest stock request is 4 MiB, which stays formable. Do the claim at the very start of `boot::run` (the free 1 MiB block is exact there). A load peak with a full card and a project edit stays **[O]** until a Syntakt ready snapshot exists, and a cheaper claim (512 KiB arena only, 320 KiB package) could be split into two 512 KiB blocks if the margin proves too thin.

## 8. Status: the seam (RC-M PR 1)

`RuntimeMemory` (`runtime/core/src/rs/src/memory/`) now owns the arena and the system package block, claimed once at the start of `boot::run` from a `MemorySource`: `StaticReserve` (the bss `DKRT_RESERVE`, every device, no behaviour change) or `FirmwareHeap` (written and unit-tested over a fake allocator, wired by `[memory] runtime_buffers = "heap"`, which no device file uses yet). One claim holds both blocks and four 16-byte guard lines, so the reader table of section 6 changes as follows: `state.rs`, `arena::init`, `resident/arena.rs` and the fake platform read the blocks from `RuntimeMemory`; the proof tools read the symbol `DKRT_RESERVE` (static) and the cell `DKRT_MEM` (claimed addresses; layout in `runtime/core/memory.toml`); `DKRT_ARENA` and `DKRT_PKG` no longer exist. A refused claim is core-only with its own cause (`CoreOnlyReason::MemoryUnavailable`, boot-info cause 6, runtime-private: `abi.toml` and the service ABI do not carry it), with an error event naming the refusal. Not yet decided for PR 2: whether a heap block is zeroed (the static one is, by the reset-path loader). The runtime-only `runtime_buffers` choice is a word beside the device object, read by `dev.rs`, not a `DeviceProfile` field.

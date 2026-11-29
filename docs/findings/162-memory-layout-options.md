# Memory layout options for the runtime: firmware heap, DDR, and the DT2 bss

Question: is the digikit runtime in the right memory? Today the resident object, the system package block (`PACKAGE_BYTES`), `ARENA` (512 KiB) and `STAGE` (128 KiB) are static bss that patchkit places in `cf.expansion` (DT2 0x47e8b000-0x47fe0000, 1,396,736 B, 51,272 B free: [161](161-runtime-ram-budget.md)). Static reads of DT2 1.17 and DN2 1.12 (main OS sections), plus the register-and-memory content of existing ready snapshots. **No emulator run was made:** `ps` showed six `digi-emud` processes at 40-116% CPU and a `mise run test`, so the one bounded run per device was skipped. Marks: **[D]** measured or read once here, **[O]** open, **[C]** corrects. Nothing is marked **[V]**: a second agent has not yet checked the bytes. Addresses are DT2 1.17 and DN2 1.12 unless a row says 1.16.

## 1. The firmware heap

| Fact | DT2 1.17 | DN2 1.12 | Evidence | Mark |
| --- | --- | --- | --- | --- |
| Allocator (operator new) | `0x4011e954`, thunk `0x4011ebd0` (4,257 call sites; a second thunk `0x4011ebd6`, 32) | `0x401202c8`, thunk `0x40120544` (3,876 sites) | `callers`, `edges` table | [D] |
| Free | `0x4011eb5a`, thunk `0x4011ebdc` (40 sites) | same code | `fw callers 0x4011eb5a` | [D] |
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

**Verdict: no. [D]** The ColdFire has no load/store window onto SHARC DDR or L2. The finding-100 numbers (sample pool at `0x8422b9c8`, ColdFire cap `0x19000000` at `0x40153af0`) are SHARC addresses and a pool offset limit, not a ColdFire mapping. What the ColdFire has:

- DSPI2 frame link (eDMA channels 28 and 29, finding 04): per block, windows into the reserved `_dl_area` in L2 (512 KiB DT2) written by DSP code in the block tail; the stock SDRAM tables "only the DSP addresses" (finding 158 section 5). About 171 words per block at 1500 blocks/s is under 0.5 MB/s, one way.
- FlexBus `0x8c000000` link port 0: the stock sample path (finding 04, "Sample data crosses FlexBus"). A write-only byte stream: per word a handshake, then 8 halfword writes (two per byte), 4,100 bytes per page, a 100 us sleep per page. The sleep alone caps it near 41 MB/s; the real rate is **[O]**. No read-back.

So nothing the ColdFire executes or reads can live in DDR. Data it only streams out already goes there (samples). Candidate moves: none for STAGE, the upload buffer or package tables (the ColdFire reads them back). Code cannot execute there at all.

## 4. DT2 bss is 24.5 MB (23.4 MiB) larger than DN2's

bss is `0x40312000-0x47e28470` on DT2 (129,066,096 B) against `0x402fd000-0x466b84d0` on DN2 (104,576,208 B): a difference of **24,489,888 B**. The "20 MiB" is 23.4 MiB. Method: `refscan` over the code, absolute references into bss only (floats and immediates to data registers dropped), size of an object = distance to the next referenced address, then matched DT2 to DN2 by function hash (`func_hash.h_loose`) and cross-checked against zero and non-zero pages of the ready snapshots. Sizes are therefore upper bounds for objects accessed through pointers.

| Range (DT2) | Bytes | What | DN2 | Touched at idle | Mark |
| --- | --- | --- | --- | --- | --- |
| `0x46f39c40-0x47e28470` after the heap | 15,657,008 | sample loader state: free-list heads, a 14,745,600 B block `0x46f63ed0` cleared once by `FUN_4015c2b0` (called from `FUN_4002cd6a`; 450 x 32 KiB, matching the loader's 0x8000-byte read chunk, finding 04), a 262,144 B block `0x47d73ed0`, tables `0x46f39ca0` (82 KB), `0x46f4ded0`, `0x46f58ed0` (45 KB each) | none (DN2's bss ends at the DMA arena) | 392 of 3,824 pages, one 4 KiB page per 32 KiB | [D]; role of the block [O] |
| `0x4067d8c4` | 2,899,968 | sample loader records and key/name tables (finding 109 tables `0x405b1368..0x405bc768`, `0x405a0f64`) | no hash match | n/a | [D] |
| three `Project` objects | 3 x 14,521,864 = 43,565,592 | `0x4099d698` (current project), `ProjectCache` slots A `0x4317b698` and B `0x43f54ca8` | 3 x 12,890,120 = 38,670,360 | current and A are 100% touched; **B 0.1% touched** | [D]; +4,895,232 B on DT2 |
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

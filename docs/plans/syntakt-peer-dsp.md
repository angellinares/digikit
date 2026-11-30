# Plan: one machine module on every DSP backend (Syntakt peer DSP)

Branch `syntakt/peer-dsp` in `/private/tmp/digi-wb-recipe-review`. Status: DRAFT, for agreement. Lives in `docs/plans/`.

Update 2026-11-30 (branch `syntakt/machine-rows`): the native peer picker is replaced by registration. A run-time machine takes a type 64..71 in the stock Syntakt tables (finding 177) and is chosen in the stock machine list; the stock change path fills the defaults (finding 178). `picker.c`, the confirm hook, the bind-time stored defaults and the lane bind are removed; the peer voice host plays the voice of each track's machine type. Statements below about a picker describe the removed design. See `docs/handovers/HANDOVER-2026-11-30-syntakt-machine-rows.md`.

## Goal

SHOT plays on DT2, DN2 and Syntakt from one module with one contract. It is the reference for how any module supports several devices. Device facts stay in `devices/*.toml`; code branches on capabilities.

## Principle

The runtime contract plan already states it (`docs/plans/runtime-contract-and-lifecycle.md`): "A small runtime that names no service and no domain concept ... Services own their domain state, policy, records, resources and versioned operations. Content modules depend on services." and "dispatch stays in `services/fx` and `services/machines`".

So a module hands everything about its machine (description, controls, voice code) to the service it depends on. The service owns it and drives a platform host through a versioned API. The runtime routes payloads by kind and steps lifecycles; it knows no DSP.

## Facts this design rests on

- The SDK machine contract is plain C: `dk_machine_desc`, `dk_voice_in`, `note_on(state, in, params)`, `render(state, in, params)` (`sdk/include/dk/gen/machine.h:12-47`). Only the calling convention is SHARC-specific.
- On DT2/DN2, `core/dsp-voice` clears voice state, calls `note_on` and `render` with the voice input and the 8 parameter words, applies the guard and handles stereo (`runtime/platform/dsp-voice/README.md`).
- The voice reads samples through `dk_sample_pool_entry` (`sdk/include/dk/sample/pool.h:43-53`), addresses in the backend's address space.
- On Syntakt today, `core/peer-audio`'s `peer/frame.c` owns machine work: note detection, cursor, gain, one selected track. The module's "renderer" is `render(pcm, out, n, gain)` and SHOT's version equals the resident fallback.
- The 512-byte mailbox has no free bytes (`wire.h:58`). Window map: finding 163.
- B0 results (findings 162, 163): the stock peer frame handler runs 86,217 instructions idle and 87,123 with four notes (maximum single run 89,884); the rest of each 126,600-instruction emulated frame is a wait loop. The peer very likely runs at 264 MHz like MAIN (176,000 cycles per frame); its CPI is not measured, so the hardware instruction budget lies between about 89,800 (CPI 1.96, the most the stock maximum allows) and 126,600 (CPI 1.39). Only a run-time measurement on the peer settles it.
- The parameter block goes at link window 0x1000..0x10ff (finding 163): no stock access on either CPU in a static scan.
- `patchkit pack` selects objects by a `devices` id list only (`pack.rs:173-263`).
- The lane's `ProcessorPart` (check, stage, activate, retire; "its section tag selects the provider") already routes a section to a service provider (machines). Its leaks: the loader sniffs the peer magic and hard-codes the one kind (`check.rs:250`, `processor.rs:90-112`).

## Today's SHARC flow

1. The module file carries a DSP section (`shot.s`, place `dsp.l2`) and machine records from its `init` builder calls.
2. `runtime/core` (`package/dsp/`) owns a SHARC-specific load pipeline (`DspSec`, `Job`, `dsp::check`), places the code in SHARC memory, and owns `core.dsp_area` and `core.dsp_cost`.
3. During that pipeline the loader calls the machines service's `DspPart` (`check_sections`, `check_rows`, `check_types`, `admit`, `claim`, `release`, `clear`, `row_step`). The service picks voice rows and returns `RowWrite`s; the loader writes them. The row layout is declared by `core/dsp-voice` (`[[registry]]`) but read and written by the service (`services/machines/src/dsp/`).
4. `core/dsp-voice`, patched into the firmware render entry, reads the rows each block and calls the module's `note_on` and `render`.

## Target

```text
MODULE        shot/src/module.c, pages.c, shot_params.h       one ColdFire part, every device
(.dkm)        voice/sharc/shot.s  or  voice/peer/shot.c       the pack keeps the device's one
                  │ records + voice payload (kind machines.voice)
                  │ [uses] machines
──────────────────┼────────────────────────────────────────────────────────────────────────
RUNTIME           ▼
CORE          load the module; route each record and payload to the service that owns its kind;
              step a provider that answers Pending (attach, detach). No DSP words.
──────────────────┼────────────────────────────────────────────────────────────────────────
SERVICES          ▼
              machines: owns the machine description AND its voice code:
                        check, admit, install, bind tracks, parameters, parking, retire
              fx:       the same for effects (follow-up)
              samples:  sample policy
                  │ VoiceHost / FxHost / SampleStore   (versioned provider APIs, published in the SDK)
──────────────────┼────────────────────────────────────────────────────────────────────────
PLATFORM          ▼                                   ▼
(hosts)       core/dsp-voice + dsp-link            core/peer-audio
              place code in SHARC memory,          place code over the mailbox,
              rows, call note_on / render          parameter block, call note_on / render
                  │                                   │
                  ▼                                   ▼
              SHARC                                peer CPU
──────────────────────────────────────────────────────────────────────────────────────────
DEVICE FACTS  devices/*.toml  dsp = "sharc" | "peer"        what the device has
              ports/<dev>-<ver>.toml                        where things are in that firmware
```

One dependency chain: module, service, host. The service is the one owner of a machine, so it never has to match code the runtime placed with tracks it binds. Platform hosts are passive: they implement a host API and own their capacity (`dsp_area`, `dsp_cost`, peer voice slots) as declared resources.

## Ownership by layer

| Layer | Owns | Does not own |
|---|---|---|
| `devices/*.toml` | `[capabilities] dsp = "sharc" \| "peer" \| "none"`; peer facts (tracks, block frames, window regions, voice slot size) | |
| SDK | The machine voice contract (C), the sample pool entry, the host APIs (`VoiceHost`, later `FxHost`, `SampleStore`), one calling-convention note per backend | Any backend's transport |
| `runtime/core` | Payload routing by service-owned kind; generic Pending steps in attach and detach | DSP, peer, sample, track or machine words |
| Services | Domain records and payloads, policy, admission, lifecycle of what they own | Mailbox layout, SHARC rows, memory placement |
| Platform hosts | Placing code, running it, transport, their capacity | Which machine plays where |
| Module | Machine description, controls, pages, one voice per backend | Device names |

## Where device specifics live

1. `devices/*.toml`: what the device has.
2. `ports/<dev>-<ver>.toml` with `ports/fw/*.toml` and generated bindings: where things are in one firmware version.
3. Platform hosts (`runtime/platform/*`): code that touches the firmware or hardware, one per mechanism.

Services, the runtime core and content modules see capabilities and host APIs only. A backend is named after its mechanism, never after a device. A new device reuses a host (same capability value) or adds one host and one capability value. A new service that needs hardware adds a host API with one implementation per mechanism; a new lifecycle mechanism (rare) is the only reason to change the runtime.

## Peer voice host (`core/peer-audio`)

- Peer side: after the stock render, for each digital track bound to a digikit voice whose note bit is set, clear the voice state and call `note_on`; each block call `render` into that track's lane. Voice state lives in a peer arena sized from `dk_machine_desc`. The guard matches dsp-voice.
- Parameters and notes (B3a): the peer host reads them from its copy of the stock 0x1b0-byte MAIN->peer frame at 0x80008000 (knob words after p-lock and LFO merge, gate, note masks, velocity, final pitch in Q31 with tune included); the offsets are port data (`ports/fw/peer.toml`, `ports/st-1.42.toml`), finding 164. No MAIN hook. The free window region 0x1000..0x10ff (finding 163) stays in reserve.
- Samples: the sample banks become sample pool entries in peer address space.
- MAIN side: implements `VoiceHost` (install voice code, bind track, set parameters, retire) over the mailbox. The Rust interface leaves `runtime/core/abi`.
- Files: `src/peer/{entry.s, host.c, guard.c, rx.c}`, `src/main/{transport.c, voice_host.c, store_reader.c}`.

## Module layout (SHOT, and the SDK template)

```text
modules/machine/digikit/shot/
  module.toml            one [[machine]], one set of params and pages
  src/
    module.c pages.c sample_view.c   ColdFire part, every device
    shot_params.h                    parameter ids and ranges, one source
    voice/
      shot_voice.h                   voice state layout and parameter decoding constants
      sharc/shot.s                   SHARC voice
      peer/shot.c                    peer voice (C, same contract)
  tests/
    voice/cases.*                    one case table for both voices
```

```toml
[[object]]
sources = ["src/module.c", "src/pages.c", "src/sample_view.c"]
place = "cf.expansion"

[[object]]
sources = ["src/voice/sharc/shot.s"]
place = "dsp.l2"
payload = "machines.voice"
requires = { dsp = "sharc" }

[[object]]
sources = ["src/voice/peer/shot.c"]
place = "peer.voice"
payload = "machines.voice"
requires = { dsp = "peer" }
```

- `place` says how patchkit links the object; `payload` names the service kind that owns it at load. `patchkit pack` resolves `requires` against device capabilities, so each device's pack holds one voice payload.
- DRY: one case table checks both voices (peer voice on the host, SHARC voice on the rig). `shot_voice.h` is the one source of the state layout and constants.
- The Syntakt-only `src/peer/module.c` and its `shot/pool.0` saved selection go. SMP selects the pool entry on every device.
- The SDK machine template gets the same `voice/<backend>/` layout.

## VoiceHost v1 (draft, for agreement)

Mechanism: a platform host publishes an `[[info]]` table named `voice_host` in the image info table, the way `core/peer-audio` publishes `peer_audio_info` today (magic, version, geometry, function pointers; `runtime/core/abi/src/peer_audio.rs:64-156`). The machines service finds it with `CoreApi::info(hash("voice_host"))`. A device has one host. No new runtime part.

Bindings: C `sdk/include/dk/host/voice_host.h`, Rust `dkrt_sdk::voice_host` (runtime/core/sdk), with a host test that the two layouts match. Not in `dkrt-abi`.

```c
typedef struct dk_voice_install {
    const void *payload;          /* the voice object as patchkit packed it for this host; opaque to the service */
    uint32_t payload_bytes;
    const dk_machine_desc *desc;  /* voices, state_bytes, state_clear_bytes, n_params, stack_bytes, max_call_depth */
    int32_t range_min[8], range_max[8]; /* the machine's [[param]] ranges, for the host's clamp */
    uint32_t cost;                /* dsp_cost_voice from the module's [uses], per voice and block */
} dk_voice_install;

typedef struct dk_voice_stats { uint32_t calls, sum, max_call, max_block, overruns, faults; } dk_voice_stats;

typedef struct dk_voice_host_v1 {
    uint32_t magic;               /* 'DKVH' */
    uint16_t major, minor;        /* 1.0; a consumer needs the same major and at least its minor */
    uint32_t size;                /* bytes; new fields only at the end */
    uint16_t tracks;              /* tracks the host can play a digikit voice on */
    uint16_t types_max;           /* voice types installed at once */
    uint32_t payload_bytes_max;
    uint32_t state_bytes_max;     /* per voice */
    uint32_t budget;              /* cost units per block the host admits (device data; provisional on the peer) */
    uint32_t flags;               /* DK_VH_STEREO, ... */
    void *ctx;
    /* All calls: UI task, non-blocking. OK, LOADING (call again later) or an E_ code. */
    int32_t (*install)(void *ctx, const dk_voice_install *req, uint32_t *type_out);
    int32_t (*bind)(void *ctx, uint32_t track, uint32_t type);  /* type 0: the stock machine */
    int32_t (*retire)(void *ctx, uint32_t type);                /* LOADING until no voice runs it */
    int32_t (*stats)(void *ctx, uint32_t type, dk_voice_stats *out);
} dk_voice_host_v1;
```

Rules:
- `req` and the payload stay valid and unchanged while `install` returns LOADING (the runtime holds the staged file while the service's attach is pending). Once any call returns something other than LOADING, the host holds no pointer into `req`, the payload or any service or module memory (it placed the payload in its own memory) and keeps no callbacks into a service. A service reload is then a plain group reload: retire, then install from the new copy.
- `retire` may return LOADING like `install`. While a type retires, its tracks play the stock fallback; the host frees its placed code and voice state only when `retire` returns OK. (Added at the runtime session's request, 2026-11-27.)
- The payload format belongs to the host kind (SHARC object with its relocations; peer position-relative code) and carries its own header and version. The service never parses it; patchkit writes it from `requires = { dsp = ... }`.
- Control values do not pass through the API: each host reads the firmware's track knob words itself (dsp-voice from the DSP frame copy; peer-audio from the stock MAIN->peer frame copy at 0x80008000, offsets from port data).
- `bind` is called for every host when the machines service sees a track's machine change. The SHARC host checks it (the firmware's track type already selects the row); the peer host selects the track. One call sequence for the service.
- `install` refuses with E_NO_ROOM when `cost * desc->voices` does not fit `budget`, or when `types_max`, `payload_bytes_max` or `state_bytes_max` is exceeded. The runtime ledger can later read the same numbers.
- `stats` feeds PROFILE_DSP rows and HEALTH, the same as SHARC rows today.

Version 1.0 is committed (`bc42f8ee7`, `sdk/include/dk/host/voice_host.h`, `dkrt_sdk::voice_host`) and sent to the runtime session. Rules added before first use (`0bb9d365e`, `ff6fd5362`): retire may answer LOADING; no retained pointers; `type_out` carries the requested type (exact or refuse, zero lets the host choose); an install without payload installs the silent voice or parks a type; the payload is copied on the first install call. Later wish (minor bump): stats per owner so HEALTH can show which module holds DSP.

## SampleStore v1 (agreed 2026-11-27)

Published by a platform host as an `[[info]]` table named `sample_store` (core/peer-audio first); consumed by the samples service (policy: which file into which pool index, card reads, conversion). The host owns placement: a PCM heap shared by all voice types and one pool table of `entries` (device data, 16) per voice type, as SHARC has one table per module.

```c
typedef struct dk_sample_store_v1 {
    uint32_t magic;  uint16_t major, minor;  uint32_t size;  /* 'DKSS' */
    uint16_t entries; uint16_t flags;   /* DK_SS_STEREO, else writes fold to mono */
    uint32_t heap_bytes; uint32_t chunk_frames;
    void *ctx;
    int32_t (*reserve)(void *ctx, uint32_t type, uint32_t index, uint32_t frames, uint32_t rate, uint32_t channels, uint32_t *token_out);
    int32_t (*write)(void *ctx, uint32_t type, uint32_t index, uint32_t token, uint32_t frame_offset, const int16_t *pcm, uint32_t frames);
    int32_t (*publish)(void *ctx, uint32_t type, uint32_t index, uint32_t token);
    int32_t (*clear)(void *ctx, uint32_t type, uint32_t index);
} dk_sample_store_v1;
```

Owner change (agreed with Em and the runtime session, 2026-11-28): the four calls take `owner` (the module record id) in place of `type`; `dk_voice_install` gains `uint32_t owner` at its end; the host keeps owner -> type, valid only while the type is installed (dropped when retire returns OK); owner 0 is reserved for silent and placeholder types the machines service installs itself and has no pool. Rules: UI task, non-blocking, OK / LOADING / error; write copies before it returns; no retained pointers; reserve refuses DK_E_NOMEM when the heap is full; publish visible from the next block, LOADING until the peer confirms; clear frees space only when no voice reads the entry; the token is the `dk_sample_pool_entry.token` epoch. A voice reads its pool from a table in its own data, as on SHARC (`_shot_sample_rec`): the payload header (DKPV v2) carries the table's offset and the host writes the entries there. Mono on the peer for now.

## DspHost v1 (agreed with the runtime session, 2026-11-28)

A device publishes ONE `[[info]]` table `dsp_host`: magic, major, minor, size, kind (sharc | peer, diagnostics only), and nullable part pointers `voices` (VoiceHost v1), `samples` (SampleStore v1), `effects` (FxHost later). Rules: services never branch on `kind`, behaviour follows which parts are non-NULL and the device capability; atomic publish, the table's magic stays 0 until every offered part is ready; each part keeps its own magic, major, minor and size and grows independently. The peer host publishes voices and samples; the SHARC host (runtime session's F1) publishes voices, later effects, samples NULL. Replaces the separate `voice_host` and `sample_store` info tables.

## Instrumentation (same standard as SHARC, off by default)

- Emulator: `cf.profile {core: "peer"}` reuses the ColdFire profile code for the second core; named through the address map.
- Peer voice host: per voice row, calls, sum and maximum per call and per block, overruns, with the peer's own timer, only while counting is on; read through the debug module's PROFILE_DSP, so `dk.profile/1` gets `dsp` and `dsp_rows` for Syntakt. Off costs one flag test per block.
- Budget as `DSP_COST` of CAPACITY from device data; peer load in HEALTH; the ColdFire cycle factor checked on the peer core.

## Test harness

- `dsp: 'audio'` asks for the device's own DSP; `resolveDsp` maps it from the capability. `'sharc'` stays for tests about SHARC. The `cold` peer special case goes.

## Handed to the runtime contract plan (2026-11-27)

Sent to the runtime session (digitakt2-59) to assess against `docs/plans/runtime-contract-and-lifecycle.md`: B2 payload routing and generic Pending, the B4 machines switch to `VoiceHost` (overlaps its RC3/RC4 machines lane), and the whole follow-up (F1-F4, which changes its `DspPart` and `core.dsp_cost` decisions). Until its routing lands, this branch keeps the lane's `ProcessorPart` stopgap (fixed in `a37f4e956`). B3 and B6 are written against `VoiceHost` and do not wait.

Reply from the runtime session (2026-11-27): it takes payload routing and generic Pending (its work; our stopgap stays until then). It recommends to Em replacing its slice 2 "DSP family" (D1-D7, which extend `DspPart`) with "DSP through hosts": routing and Pending, then F1-F3 under the byte-identical SHARC memory and golden-hash guard, with the `services/machines` edits landing in that family. Timing: after its stack A, the lfo redesign and slice 2's State family. The `VoiceHost` API shape in the SDK stays ours; the runtime session consumes it, so it is agreed with that session before B3. The runtime session reports Em approved "DSP through hosts" in place of its D1-D7 (to confirm with Em here). When the `VoiceHost` shape is settled on this branch, send digitakt2-59 the header path and version so its F1 builds against it.

## Order of work (this branch)

| Step | Content | Proof |
|---|---|---|
| A | Merge main and the SHOT lane; renderer-retirement and identity fixes | Host checks (running) |
| B0a Peer profile | `cf.profile {core: "peer"}`; a stock section 7 address map | Host test of the core selector; one bounded run |
| B0b Peer headroom | Static: a free region of the link window. Measured: stock frame handler work vs wait loop, idle and with notes. Finding doc | Numbers; decides voice count and pitch interpolation |
| B1 Capability | `dsp = "peer"`, drop `peer_audio`; update `devdata.rs:328,346`, `devgen.rs:726`, `controller.rs:5730-5776`, `control/firmware.rs:38`, `boot/runtime.rs:5872`, `test-support/inputs.ts:62-64`, `parse.ts`, profiles `has_dsp` | Host tests |
| B2 Payload routing | Generalise the lane's `ProcessorPart` into a payload part: the loader finds the owning service by the section's kind in its table (no magic sniffing), with generic Pending in activate and retire. `VoiceHost` API in the SDK. Peer interface out of `runtime/core/abi` | Assembly cases: routing by kind, one refusal, Pending stepped |
| B0 consequence | Voice admission on the peer uses a host-declared budget from device data, set conservatively, and the run-time counters (B3) plus the guard (fault, disable after repeated overruns, as dsp-voice) protect the stock engine. The real budget is measured on hardware with the B3 counters before the cap is raised | Device data value marked provisional |
| B3a Note and knob sources | Static: where the Syntakt firmware holds per-track note pitch, velocity, gate, note start and the 8 machine knob words for the digital tracks (the stock 0x1b0-byte MAIN->peer frame, or MAIN track state through port anchors). Decides whether the peer reads the stock frame or MAIN writes the parameter block at 0x1000 | Finding with addresses; port entries |
| B3 decisions (2026-11-27) | Syntakt follows DT2's tune model: the TUNE knob (frame word 1, mirror index 18) is the tune slot, folded into pitch; digikit params 0..6 map to mirror indices 19, 20, 21, 22, 23, 25, 26 (7 params; DT2 has 6). A faulting type is disabled until installed again (matches DT2's "until the next start"). Wire v4, stats at window 0x10001000, payload DKPV v1 (B3-1: c47bdf20c, 377f17fcd) | Host tests |
| B3 Peer voice host | `core/peer-audio` implements `VoiceHost`; machine contract on the peer; parameter block; guard; counters; frame.c loses machine work | `frame-host.c` host tests |
| B3b Peer in the Profile pane | `DSP_COST` and HEALTH for the peer through the existing code | Workbench host tests; one screenshot |
| B4 Machines (narrowed) | The runtime session owns the machines switch (its design `out/runs/hot-reload/dsp-hosts-design.md` §4). Decided by Em (option A, 2026-11-27): only the lane's branch-only files `services/machines/src/peer_renderer.rs` and `peer_renderer/lane.rs` call `VoiceHost` instead of the mailbox; no other machines file changes; the runtime session's switch deletes them with the cfg forks. The runtime session agrees; on merge conflicts in `services/machines/dks/build/*.dko.json` take main's and regenerate, never hand-merge; its machines switch deletes the peer_renderer files | Host tests with a fake `VoiceHost` |
| B5 Samples | `SampleStore` API; peer pool behind it; capability selection | Host tests |
| B6 SHOT | New layout, shared ColdFire part, peer voice with start, end, play mode, pitch (mono); `requires` and `payload` in pack | Voice case table on host and rig; pack unit test |
| B7 SDK and docs | Template, modules/README, digikit-module skill references, device-data.md, ARCHITECTURE | Docs build, template check |
| B8 Device tests | `dsp: 'audio'`; peer-picker is gone (registration, finding 177): the machine-rows device tests own the selection facts; replace the intermittent reproducer with an event wait; rc4's empty-card SHOT test | Named device tests, ST and DT2/DN2 |
| C Sample destination | Port rc4's Workbench destination chooser (`sample-locations.ts`) | Host tests; one upload-and-play device test |
| D Gate | `mise run test:plan`, `mise run test`, static checks | Gate output in the PR |

Effort: B about 4 days of agent time, C about half a day. Confidence medium. B0 can reduce B3 and B6.

## Decisions

1. Harness: `dsp: 'audio'` resolved by capability (recommended).
2. Pitch on the peer: linear interpolation if B0 shows headroom, else nearest sample.
3. Out of scope: peer audio in the hardware `device` patch set and stereo from the peer.

## Follow-up (separate plan item): SHARC and FX on the same path

| Step | Content | Proof |
|---|---|---|
| F1 | SHARC voice code becomes a `machines.voice` payload; `core/dsp-voice` + `dsp-link` implement `VoiceHost`; the row code moves from `services/machines/src/dsp/` into the host next to its `[[registry]]` | SHARC memory after load byte-identical (dump compare, both devices); golden hashes unchanged |
| F2 | `runtime/core` drops `DspPart`, `DspSec`, `Job`, `package/dsp/` and the DSP-specific take-down states; `core.dsp_area` and `core.dsp_cost` become host resources | Assembly cases; `check:layers` |
| F3 | FX: effect code becomes an `fx.effect` payload owned by the fx service; an `FxHost` API on the SHARC host | FX conformance and goldens unchanged |
| F4 | Samples: remaining storage writers behind `SampleStore` | Host and assembly tests |

After it, a new DSP backend is one platform host plus a capability value and a port file; a new machine or effect module is a module only. Effort about 4 to 6 days; risk medium to high (moves the working DT2/DN2 load path, including main's take-down and live reload logic). Byte compares of SHARC memory are the guard.

# Syntakt 1.42: peer audio continuity and TUNE

Marks: **[D]** measured or read once, **[O]** open, **[C]** corrects an earlier claim. Nothing here is **[V]**: a second agent has not checked it against image bytes. Measured on the Syntakt OS 1.42 emulator with the sine fixture `test/sine`, in the `st` half of `runtime/core/tests/machines/voice-path.device.test.ts`. Fixes: commits `bdd5a2483`, `cfa991dfc`, `9ecf72cfb` on `syntakt/peer-dsp`. Context: [136](136-syntakt-peer-cpu.md) (capture), [163](171-syntakt-peer-headroom.md), [165](173-syntakt-peer-frame-layout.md).

## Symptom

A 450 ms note captured about 235 ms of audio, with jumps at 32-sample edges. The sine read about 269 Hz.

## Test clock **[D]**

`elapsed` was a raw instruction count. Clients divided it by 132,000 per ms. The Syntakt runs 189,928,000 instructions per second (`devices/syntakt.toml`), so every wait was 1.44 times too short. Fix (`bdd5a2483`): the daemon reports emulated base-rate instructions at its boundary (`packages/emulator/control/src/controller.rs`, `packages/emulator/coupled/src/lib.rs`).

## The peer was not the cause **[D]**

- The peer took every frame MAIN raised (`frames_raised` = `frames_taken`).
- The largest frame handler run was 93,683 instructions, against 126,619 available per frame.
- The voice host plus the sine is about 1.4% of peer instructions.
- Stock firmware showed the same losses.

## Dropped frames **[D]**

About 10% of frames were dropped by the resync in `MailboxPeer::frame_source` (`packages/emulator/periph/src/peer.rs`). A resync probe showed:

- Every resync had MAIN in the counting idle loop (`addq.l #1,(counter).l; bra.s`, PCs `0x479f29c6` and `0x479f29cc`).
- `late` was about `gap - 1`, with gaps up to about 247k ticks.

Cause: `run_peer` looked one tick before a deadline, one instruction crossed it, and `advance_idle` asked `next_deadline`. That call omits deadlines already passed, so it got none and skipped the rest of the chunk. Fixes (`cfa991dfc`, `packages/emulator/boot/src/runtime.rs`, `peer.rs`): `frame_due` stops the idle skip; ram-clear acceleration is capped at the deadline; a resync keeps the deadline grid.

## Capture skips **[D]**, **[C]**

`capture_peer_audio` skipped any doorbell edge less than half a period after the last read. That discarded 15 to 19% of real frames: each delivered frame makes exactly one doorbell edge. Fix: one block per delivered frame.

**[C]** [136](136-syntakt-peer-cpu.md) describes the capture as reading at MAIN's doorbell edge. The half-period skip rule in the code (an edge "within half a frame is the same frame") was not stated there and was wrong. The rule is gone.

## Counters **[D]**

| Run | due | delivered | dropped | merged | edges | skipped | captured |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Before fixes (window 462 ms, about 693 frames expected) | 641 | 573 | 68 | 0 | 574 | 94 | 480 |
| After the capture fix | 649 | 594 | 55 | n/a | n/a | 0 | 594 |

After all fixes `missing_blocks` stays 0 and the WAV is 451 ms continuous.

## TUNE **[D]**

With continuous audio the sine read 268.93 Hz, +47.7 cents.

- Track 1's TUNE word (MAIN frame `0x80002000 + 2`, voice 0, table index 18) is `0x407a` in the default project from boot, with the stock machine too.
- The peer host folds `TUNE - 0x4000` into pitch by design, so the pitch was right for the track.
- Run-time machines had no TUNE knob on the Syntakt (`tune` unset in `[modules.knobs]`).
- Stock TUNE row on Syntakt 1.42: row `0x9e` (158) of the parameter table at `0x4022d83c` (52-byte rows): owner 0, mirror 18, min `0x2800`, max `0x5800`, default `0x4000`, flag 1. **[V]** Second agent read the image bytes (MAIN OS section, file offset = address - `0x40000400`): the table hash matches the `cf.param.data.descriptor_table` anchor, row 158 is `00000000 00000012 00002800 00005800 00004000 00000001`. The same shape (mirror 18, `0x2800..0x5800`, default `0x4000`, flag 1) is at rows 166, 174, 198, 206 and 214 for owners 1, 2, 5, 6 and 7.
- DT2 uses row `0xca`. On the Syntakt that is another row (owner 5, mirror 22). **[V]** Row 202 reads `00000005 00000016 00000000 00007f00 00004000 00000000`.
- Fix (`9ecf72cfb`): run-time machines get the stock TUNE row; `main_frame` is device data.

## Counters in status **[D]**

`status.audio.continuity` now reports the counters above, and `missing_blocks` is real. Both are always on and cost one increment per frame.

## Open **[O]**

`run_until_pc` (`packages/emulator/boot/src/runtime.rs`, about line 1935) runs MAIN without the peer. It serves host-invoked guest calls only. The peer's real clock on hardware ([163](171-syntakt-peer-headroom.md)) still decides the device budget.

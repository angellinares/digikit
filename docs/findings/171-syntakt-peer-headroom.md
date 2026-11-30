# Syntakt 1.42: peer CPU headroom of the stock frame handler

Marks: **[D]** measured once, **[O]** open. Context: [finding 136](136-syntakt-peer-cpu.md) (the peer and its frame handler at 0x40000934).

## Result

- **[D]** The stock frame handler runs 86,217 peer instructions per frame with nothing playing. The core runs about 126,600 instructions between two frames (2,085 frames in 2 emulated seconds, 264,000,000 instructions). In this model the handler is about 68 % of the frame.
- **[D]** The rest, about 40,400 instructions per frame (about 32 %), is a single-PC wait loop at 0x4000106e (84,235,241 of the 264,000,289 instructions). In this model it is free time. Nothing else runs outside the handler.
- **[D]** Four note-ons on MIDI channels 1 to 4 (key down, held) moved the handler to 87,123 per frame (+900, about 69 % of the frame). The largest single handler run since the core started rose from 86,225 (idle) to 89,884 (after the notes).
- **[O]** Whether the four notes started digital voices was not checked (no audio capture in this run), so the +900 is a lower bound for the cost of voices. The handler's cost is nearly all fixed work (the 0x1b0-byte window copy and the rest of the stock per-frame engine).
- **[O]** The device budget depends on the real clock of the peer, which is not known. The emulator in this run uses 189,928,000 instructions per second (264 MHz at CPI 1.39), which gives 126,600 instructions per frame. Under the old model of finding 136 (one instruction per tick at 132 MHz) the budget would be 88,000 and the handler would use 98 %. The measured maximum of 89,884 would overrun that budget, which suggests that the old model is too low (inference). The open item on the peer clock in finding 136 decides it.
- **[O]** What the "instructions" mean: the core counts what an accelerated loop replaces (finding 136 notes the clear loop). The profile turns the native kernels off, so every instruction is stepped and counted once. The ratio of an instruction to a real peer cycle is not measured here.

## Method

Emulator only, stock image, MAIN and peer in lock step (1 peer instruction per MAIN instruction). `cf.profile {core: "peer"}` ([CONTROL.md](../CONTROL.md)) samples every peer instruction; `isr_instructions` counts from the interrupt to the RTE that restores the mask. On a paused daemon: step 132,000,000 instructions at a time until the handler ran 100 times (7 steps after the cold boot), clear the profile and measure a window of 264,000,000 instructions idle, then clear again, queue `90 3c 64 91 40 64 92 44 64 93 48 64` on MIDI DIN and measure 264,000,000 more. `wb profile report --peer-frames` ([INSTRUMENTATION.md](../INSTRUMENTATION.md#profiles)) computes the frame split; the frame length (126,619 instructions) comes from `devices/syntakt.toml`.

```sh
D=out/runs/peer-frames
mise run emu:serve -- firmware/Syntakt_OS1.42.syx --run-dir $D      # paused, cf-profile daemon
mise run emu:ctl -- --run-dir $D call cf.profile enable=true core='"peer"'
mise run emu:ctl -- --run-dir $D step 132000000                      # repeat until frames_taken > 100
mise run emu:ctl -- --run-dir $D call cf.profile enable=true core='"peer"'
mise run emu:ctl -- --run-dir $D step 264000000
node tools/devtools/wb.mjs profile record --cpu peer --since-boot --run-dir $D --out $D/idle.json
node tools/devtools/wb.mjs profile report $D/idle.json --peer-frames devices/syntakt.toml
# notes: clear the profile, `call midi.in bytes=903c64913c64923c64933c64 period=0`, step 264000000, record to notes.json, report
```

Rerun with this command (peer-frames report): idle 86,217 per frame (largest run 86,225), outside 40,403; four notes 87,123 per frame (largest run 89,884), outside 39,495. Same numbers as above.

## Address names

**[O]** No address map names section 7. `cf` maps cover MAIN's image only (the cfdb is MAIN); the peer's addresses (SDRAM 0x40000000..) overlap MAIN's address space and `dk-addrmap` has no peer CPU. `ports/fw/peer.toml` names three MAIN-side sites of the thread that feeds the peer. A section 7 map needs a peer database (a disassembly of section 7, finding 136 lists 132 functions) and a `peer` value of `cpu` in dk-addrmap and dk.profile/1.

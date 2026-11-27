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

Emulator only, stock image, MAIN and peer in lock step (1 peer instruction per MAIN instruction). `cf.profile {core: "peer"}` ([CONTROL.md](../CONTROL.md)) samples every peer instruction; `isr_instructions` counts from the interrupt to the RTE that restores the mask. The tool steps until the handler ran 100 times (7 emulated seconds after the cold boot), clears the profile and measures 2 emulated seconds idle, then clears again, queues `90 3c 64 91 40 64 92 44 64 93 48 64` on MIDI DIN and measures 2 more.

```sh
uv run python -m tools.emulator.native_emu --daemon --build-only   # prints the cf-profile digi-emud
DIGI_EMUD=dist/native-target/nogen/cfprof/release/digi-emud \
  node tools/devtools/peer_headroom.mjs --syx firmware/Syntakt_OS1.42.syx --run-dir out/runs/peer-headroom --seconds 2 --notes 4
```

The profile JSON is in `out/runs/peer-headroom/peer-idle.json` and `peer-notes.json`. The run took about 35 s of wall time.

## Peer clock

- **[V]** Static: section 6 (peer stage 1) has the only clock-module write in either peer section. It reads PLL_DR (0xFC0C0004) at 0x8000058e (operand at 0x590), ANDs 0xFFFF83FF, ORs 0x1800 (OUTDIV3 = 6, the eSDHC divider), writes at 0x800005a0, and polls PLL_SR (0xFC0C0008) with `btst.b #4` (loop 0x800005b8..0x800005c2). Section 6 touches only 0xFC0C0004 and 0xFC0C0008. Section 7 has no 0xFC0C00xx reference. Neither section writes PLL_CR or OUTDIV1/2, so the peer keeps its reset-config dividers. MAIN's bootstrap does the same single-field write.
- **[D]** MAIN's readout (finding 07, 2026-11-08): PLL_CR 0x1015 (fVCO 528 MHz), PLL_DR 0x00071861 (core 264 MHz, bus 132 MHz).
- **[D]** Inference: the peer runs at 264 MHz core. That is 176,000 cycles per 1,500 Hz frame. At CPI 1.39 that is 126,619 instructions. At CPI 2.0 it is 88,000. The stock maximum of 89,884 instructions would need a CPI of at most 1.96 to fit.
- **[O]** The peer's reference clock and reset pins, its CPI (mac.l-heavy code from DDR), and its part identity (no CIR read). A direct check needs a run-time measurement on the peer: its own timer around the frame handler.

## Address names

**[O]** No address map names section 7. `cf` maps cover MAIN's image only (the cfdb is MAIN); the peer's addresses (SDRAM 0x40000000..) overlap MAIN's address space and `dk-addrmap` has no peer CPU. `ports/fw/peer.toml` names three MAIN-side sites of the thread that feeds the peer. A section 7 map needs a peer database (a disassembly of section 7, finding 136 lists 132 functions) and a `peer` value of `cpu` in dk-addrmap and dk.profile/1.

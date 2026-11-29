# Syntakt 1.42: who uses the peer link window

Marks: **[V]** verified against image bytes by a second agent, **[D]** measured or read once, **[O]** open. Context: [finding 136](136-syntakt-peer-cpu.md) (the peer CPU), [finding 171](171-syntakt-peer-headroom.md) (its headroom).

## The window

**[D]** The window is FlexBus CS0, 128 KB. MAIN sees it at 0x10000000. The peer sees it at address 0.

## Ranges

All **[V]**, static, except the rows marked otherwise.

| Window range | Use | Evidence |
| --- | --- | --- |
| 0x0..0x1af | MAIN writes, peer reads. Words 0x0..0xf also carry the handshake. | MAIN eDMA ch 47 TCD at 0x400a4e44: SADDR 0x80002000, DADDR 0x10000000, CITER/BITER 0xde1b (ELINK to ch 47, count 0x1b), NBYTES 0x10 set at 0x400a2f04: 27 x 16 = 0x1b0 bytes. The peer ISR at 0x40000934 copies 0x1b0 bytes from 0 to 0x80008000. Handshake: MAIN 0x40082fc6, 0x40082fd4, 0x400828d8, 0x4008309c..0x40083354. Peer init 0x40000e66..0x40000fa8. RAM test: MAIN 0x400832ae and 0x400832ba, peer 0x40000b46 and 0x40000b50 touch words 0 and 4 only. |
| 0x1b0..0x5af | Peer writes, MAIN reads | Peer 0x40000ac6 sets DADDR to [0x4004f6e0]+0x1b0, SADDR 0x80003840, CITER/BITER 0xde40, NBYTES 0x10 set at 0x40001040. MAIN TCDs at 0x400a480e and 0x400a4b00 (SADDR 0x100001b0, DADDR 0x80003d50, CITER 0xde40: 0x40 x 16 = 0x400 bytes) read it. Peer init clears 0x0..0x5af (`pea 0x5b0` at 0x40000e98, byte clear 0x40009f08). |
| 0x5b0..0x5ff | Free | No hit. |
| 0x600..0x7ff | digikit mailbox (`runtime/platform/peer-audio/src/wire.h`) | No stock access found. |
| 0x800..0xfff | Stock image stream | MAIN pushes 0x10000800 and 0x800 at 0x40082fe8. Peer 0x40000fae reads 0x800 bytes from 0x800. |
| 0x1000..0x1ffff | Free | No hit. The `ori.l #0x10001000` at MAIN 0x402a816a lies in table bytes (inference). |

## Method

**[D]** refscan over MAIN section 3 (base 0x40000400) and peer section 7 (code ends 0x40009f1c). Every hit was disassembled. Instruction sweep coverage: MAIN 95.9 %, peer code 97.9 %.

**[V]** The peer's window pointer [0x4004f6e0] is loaded only at 0x40000ac6, 0x40000bae, 0x40000e4c and 0x40000e9c (init and the ISR). It is never stored after the init loop clears it, and it is used only with offsets 0..0xc. Every other window address on both CPUs is an absolute literal.

**[V]** Two more MAIN references to 0x10000000 are not window accesses. 0x40082510 sets up FlexBus CS0 (CSAR0 0x10000000, CSMR 0x10001, CSCR 0x100780). 0x4009b1e6 loads #0x10000000 into d6/d7 in an EMAC routine as a fixed-point constant (inference). No other absolute, immediate or PC-relative reference was found in either sweep (lower bounds).

## Open

- **[O]** An access through a pointer computed at run time cannot be excluded statically.
- **[O]** DMA channels other than 47 and 54 were not traced.
- **[O]** Whether 0x402a816a is table data was not checked.

## Use

The digikit per-track parameter block goes at window 0x1000..0x10ff (MAIN 0x10001000, peer 0x1000). Before this scan nothing in the repo showed 0x600..0x7ff free. This scan is the first evidence.

**[C]** Finding 178: the frame words are the working copy of a knob (slewed, plus mod matrix and LFOs, every tick), not the stored knob value; the stored value is in the sound object.

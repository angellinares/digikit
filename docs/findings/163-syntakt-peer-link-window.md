# Syntakt 1.42: who uses the peer link window

Marks: **[D]** measured or read once, **[O]** open. Nothing here is **[V]** yet. Context: [finding 136](136-syntakt-peer-cpu.md) (the peer CPU), [finding 162](162-syntakt-peer-headroom.md) (its headroom).

## The window

**[D]** The window is FlexBus CS0, 128 KB. MAIN sees it at 0x10000000. The peer sees it at address 0.

## Ranges

All **[D]**, static.

| Window range | Use | Evidence |
| --- | --- | --- |
| 0x0..0xf | Handshake words | MAIN 0x40082fc6, 0x40082fd4, 0x400828d8, 0x4008309c..0x40083354. Peer init 0x40000e66..0x40000fa8. RAM test: MAIN 0x400832ae and 0x400832ba, peer 0x40000b46 and 0x40000b50 touch words 0 and 4 only. |
| 0x10..0x1af | MAIN writes, peer reads | MAIN eDMA ch 47 TCD at 0x400a4e44: SADDR 0x80002000, DADDR window+0, 27 minor loops of 16 bytes = 0x1b0. The peer ISR at 0x40000934 copies 0x1b0 bytes. |
| 0x1b0..0x5af | Peer writes, MAIN reads | Peer 0x40000ac6 sets DADDR to [0x4004f6e0]+0x1b0 with CITER 0x40. MAIN TCDs at 0x400a480e and 0x400a4b00 read it. Peer init 0x40000e98 clears 0x0..0x5af (byte clear 0x40009f08, length 0x5b0). |
| 0x5b0..0x5ff | Free | No hit. |
| 0x600..0x7ff | digikit mailbox (`runtime/platform/peer-audio/src/wire.h`) | No stock access found. |
| 0x800..0xfff | Stock image stream | MAIN 0x40082fe8 copies 0x800 bytes to window+0x800. Peer 0x40000fae reads 0x800 bytes from 0x800. |
| 0x1000..0x1ffff | Free | No hit. The `ori.l #0x10001000` at MAIN 0x402a816a lies in table bytes (inference). |

## Method

**[D]** refscan over MAIN section 3 (base 0x40000400) and peer section 7 (code ends 0x40009f1c). Every hit was disassembled. Instruction sweep coverage: MAIN 95.9 %, peer code 97.9 %.

The peer's window pointer [0x4004f6e0] is loaded only at 0x40000ac6, 0x40000bae, 0x40000e4c and 0x40000e9c (init and the ISR). Every other window address on both CPUs is an absolute literal.

## Open

- **[O]** An access through a pointer computed at run time cannot be excluded statically.
- **[O]** DMA channels other than 47, 54 and the two read TCDs were not traced.

## Use

The digikit per-track parameter block goes at window 0x1000..0x10ff (MAIN 0x10001000, peer 0x1000). Before this scan nothing in the repo showed 0x600..0x7ff free. This scan is the first evidence.

# Syntakt 1.42: the MAIN-to-peer frame, field by field

Marks: **[V]** verified against image bytes by a second agent (`out/sections/st-1.42`, sha matches `firmware/Syntakt_OS1.42.syx`), **[D]** read once in the decompiled MAIN and peer images (static, no emulator), **[O]** open, **[C]** corrects an earlier claim. Rows and claims without **[V]** were not checked by a second agent. Context: [143](143-syntakt-analog-frame.md) (parameter block, analog frame), [161](169-syntakt-native-rows.md) (native rows), [162](170-syntakt-peer-picker.md), [163](171-syntakt-peer-headroom.md), [164](172-syntakt-peer-link-window.md) (window map: frame at window `0x0..0x1af`). Addresses are Syntakt 1.42; MAIN is `st-1.42`, the peer is section 7 (`st-1.42-peer` database).

## One index for everything: the record index

**[D]** Sound parameter `index` is the mirror index (descriptor `+4`) of the parameter table at `0x4022d83c` (505 rows, 52 bytes; `FUN_400a5cc2` returns `+4`; `SoundParameterSet::vfunc_30` passes it to `FUN_400a30ca`). Track `t`, index `i` sits at byte `0x1c + 2*i + 0x8e*t` of the parameter block `0x800021b0`. `FUN_400979ca` makes the working copy at `0x80006348` with the same layout, so the same formula holds there (`FUN_400979ca` copies `+0x754..+0xda0` to `0x80006a9c` = state + `0x754`). The frame code addresses the working copy as `state + 0x8e*t + K`, so **index = (K - 0x1c) / 2**. The peer rebuilds the same layout at `0x80003c40` (the ISR `0x40000934` writes the same offsets) and hands the machine renderers `record = state + 0x1c + 0x8e*v` (`FUN_40004324` at `0x40004486`), so a peer machine reads index `i` at `record + 2*i`.

Index ranges (parameter table owners): 0..16 trig and LFO fields, 17..26 the digital machine words, 27..38 FILTER (owner 47), 39..51 AMP (owner 45), 52..53 portamento. Values are 16 bit; `0x7f00` is the top of a 0..127 range (value << 8).

## Frame layout (MAIN `0x80002000`, 0x1b0 bytes, 8 digital voices `v` = 0..7)

Built in `vector_191_handler` `0x400a38ce` (the frame loop after `FUN_400965a4`), sent by eDMA ch 47, copied by the peer ISR `0x40000934` to `0x80008000`.

| Offset | Size, stride | Meaning | Source on MAIN | Reader on the peer | Mark |
| --- | --- | --- | --- | --- | --- |
| `0x00 + 0x14*v` word 0 | u16 | machine type `<< 8` (the peer reads the high byte); index 17 slot | `(i8)0x80002f50[v] << 8` | `FUN_40004324` (type -> class table `0x40014950`) | **[V]** |
| word 1 | u16 | index 18: **TUNE** of every digital machine (default `0x4000`, range `0x2800..0x5800`) | working copy | `FUN_40002596` reads `record + 0x24` | **[V]** |
| words 2, 3, 4, 6, 9 | u16 | indices 19, 20, 21, 23, 26: machine knobs (table below) | working copy | machine functions | **[V]** |
| word 5 | u16 | index 22: knob; MAIN sends `0x7f00 - value`, except for machine types 0x25 and 0x2c (no inversion) | frame loop in `vector_191_handler` | machine functions | **[V]** |
| word 7 | u16 | index 24: **gate**, not a knob. `rec[+0x80] != 0 ? 1 : (rec[+0x6e] > 0x7eff)` i.e. AMP MODE set, or AMP HOLD at maximum | tick, `rec + 0x4c` | `FUN_40004324` `0x4000444c` -> voice state `+0x3ec` | **[V]** |
| word 8 | u16 | index 25: knob | working copy | machine functions | **[V]** |
| `0xa0 + 8*v` | 4 x u16 | indices 27 (FILTER TYPE), 29 (RESO or GAIN), 37 (BASE), 38 (WDTH) | rec `+0x52, +0x56, +0x66, +0x68` | filter `FUN_400019d6` (`param_1`) | **[D]** |
| `0xe0 + 0xe*v` | 7 x u16 | AMP: indices 40 ATK, 41 HOLD, 42 DEC, 43 SUS, 44 REL, 50 MODE, 51 AENR | rec `+0x6c,+0x6e,+0x70,+0x72,+0x74,+0x80,+0x82` | amp envelope `FUN_40001476` via `FUN_4000168e` | **[D]** |
| `0x150 + 4*v` | u32 | smoothed note, **note << 16** (127 = `0x7f0000`), transpose and portamento in, TUNE not in | `0x80004688[v]` (`FUN_4011a1ac` of `0x800046b8[v]` = note << 16) | `FUN_40004324` `0x40004496` passes it to the machine call as the note | **[V]** |
| `0x170 + 2*v` | u16 | event velocity, `1..127 << 8` (trig default `0x6400`) | `0x80004670[v]` = event word 5 | only the unreferenced `FUN_400024e0` | **[V]** copy and reader; **[O]** upstream encoding of event velocity |
| `0x180` | u8 | note start mask (bit v) | `uVar10 & ~mute` | arg3 = `u16(0x180) & ~u16(0x182)` | **[V]** |
| `0x181` | u8 | note release mask | `local_50 & ~mute` | arg4 = `u16(0x182) \| byte(0x181)` | **[V]** |
| `0x182` | u16 (mask in byte `0x183`) | kill (choke) mask | `_DAT_43bdf440 & 0xff` | arg4 and arg3 (see below) | **[V]** |
| `0x184` | u32 | `DAT_402d7360` | copy | `0x8000a07c`, read at `0x4000584c` (`FUN_40005728`) | **[O]** role |
| `0x188 + 4*v` | u32 | **filter cutoff**, Q31 note units (`0x7f000000` = note 127) | `FUN_40095734(rec+0x52, keytrack, note, v)` | filter `FUN_400019d6` `param_3` | **[C]** **[V]** |
| `0x1a8` | u8 | kill or mute mask (bit v) | `byte(0x43bdf440) \| mute` | arg5 of `FUN_4000168e` (AMP) | **[V]** |
| `0x1a9..0x1af` | 7 bytes | no writer or reader found | | | **[O]** |

## Answers

### 1. Knob mapping

**[V]** The frame words (words 1..6, 8, 9 = indices 18..23, 25, 26 for types 0-7, 0x24, 0x25, 0x26, 0x2c) and the peer class table (non-zero only for those types) are verified; the machine table at `0x41b9fc0c` is **[O]** (knob order confirmed by names only). The machine's eight descriptors are in the 44-byte machine table at `0x41b9fc0c + 44*type` (built at boot by `FUN_40188796`; field n at `+8 + 4n` holds a parameter code, the row of the parameter table). Field n is knob n of the SYN page: the manual's parameter order (Syntakt manual, A.2) matches field order for all of types 0-7. Digital machine types are 0-7 and 36, 37, 38, 44 (the ids without an analog handler; the peer class table `0x40014950` maps exactly these to classes 0..11).

Knob position -> record index -> frame word, for the types whose fields read cleanly:

| Types | k1 | k2 | k3 | k4 | k5 | k6 | k7 | k8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 BD MODERN (TUNE SWEP PNCH DEC SMOD TMOD MENV OVER) | 18 (w1) | 21 (w4) | 23 (w6) | 25 (w8) | 19 (w2) | 20 (w3) | 22 (w5) | 26 (w9) |
| 1 SD BASIC, 2 CY ALLOY, 3 PC CARBON, 6 SD VINTAGE | same as 0 | | | | | | | |
| 4 SY TONE (TUNE RATIO PNCH DEC FDBK MOD MENV OVER) | 18 | 19 (w2) | 23 | 25 | 21 (w4) | 20 | 22 | 26 |
| 5 SY CHORD (TUNE WAVE PNCH DEC TYPE BAL FENV OVER) | 18 | 21 | 23 | 25 | 20 | 19 | 22 | 26 |
| 7 CP VINTAGE (TUNE SPCR PNCH DEC BAL BODY BENV OVER) | 18 | 21 | 23 | 25 | 20 | 19 | 22 | 26 |
| 36 SY TOY (TUNE FORM PNCH DEC IMP BRIG PART OVER) | 18 | 19 | 23 | 25 | 20 | 21 | 22 | 26 |
| 37 SY BITS (TUNE DET BAL DEC WAVE SRR BR OVER) | 18 | 19 | 20 | 25 | 22 | 21 | 23 | 26 |
| 38 SY SWARM (TUNE DET MIX DEC NMOD ANIM SUB OVER) | 18 | 21 | 22 | 25 | 19 | 20 | 23 | 26 |
| 44 SAMP (TUN1 SMP1 FLT1 DEC1 TUN2 SMP2 MIX OVER) | 18 | 19 | 20 | 25 | 22 | 23 | 21 | 26 |

(Type to name binding is by the descriptor's short names and the manual order; the type id to name binding itself is **[O]**. Types 0-7 and 37 were resolved fully; 36 and 44 needed the initializer's byte patches resolved by hand, the rest of 36 matches the manual.)

All eight knobs of every digital machine lie in the `0x00 + 0x14*v` block. None lives in `0xa0` or `0xe0`. The knob set is indices 18..23, 25, 26 (frame words 1..6, 8, 9). Index 17 (word 0) and 24 (word 7) are never a digital knob: MAIN overwrites them with the machine type and the gate. Word 5 (index 22) is the only inverted word; the inversion is skipped exactly for the two machines (0x25, 0x2c) that use index 22 as a plain value (WAVE, TUN2); for the others index 22 is the envelope-like knob (MENV, FENV, BENV, PART, MIX). TUNE (index 18, word 1) is common to all.

**[D]** The lane's native rows (finding 169 and `devices/syntakt.toml` `[modules.knobs]`: `slot_base = 25`, `param_slots = [0,1,2,3,4]`, template `0xd5` = row 213 'Decay', mirror 25) take their knob positions from the DT2 model: `runtime/platform/rows/module.toml` says the slot "fixes the mirror index (25, 26, 27, 28, 31, 32, 33, 34)". If the Syntakt builder uses `slot_base + slot` as the mirror index, digikit params 0..4 write indices 25..29: index 25 and 26 are DEC and OVER (words 8, 9), but indices 27..29 are the **filter** TYPE, FREQ and RESO of the track. **[O]**: not checked in the builder; it must be settled before a digikit Syntakt machine has its own knobs. The Syntakt digital knob indices are 18, 19, 20, 21, 22, 23, 25, 26, not 25..32.

### 2. Mask roles

**[V]** The mask forms and the peer use (last bullet) are verified; the rest is **[D]**. Event bookkeeping in the tick (the event loop of `vector_191_handler`, `0x400a3f..` to `0x400a4a..`):

- A note-on event (event flag `0x80`) stores the event velocity at `0x80004670 + 2t`, sets bit t in `uVar18` (this tick's starts), and clears it in `local_60`. A note-off or end clears the track and sets bit t in `local_60`. `local_50 = local_60 | (local_54 & ~uVar18)` collects voices that end this tick (note-off, or stolen by a new note).
- After the loop `local_60 = ~mute & uVar18`; `uVar10` starts as this and drops tracks whose state word at `0x80002964 + 0x7c*t` is 3 and whose bit is in `0x80003152` (meaning **[O]**). So **`0x180` = note start (trig this tick), minus mute**.
- **`0x181` = note release (note-off or steal this tick), minus mute.** There is no "held" mask in the frame. A peer voice is held from its start until a release, or until a kill.
- **`0x182` (value in byte `0x183`) = kill or choke**: `_DAT_43bdf440` is set at a note-on from the sound's choke mask (`sound + 2 + (t + 0xafe)*2`), minus the triggering track. The tick forces AMP HOLD `0x7f00`, DEC `0`, REL `0` for those tracks.
- Peer use. `FUN_40004324(…, arg3, arg4)` sets voice `+0x34` = bit v of arg3 (start, `0x180 & ~0x182`) and `+0x3c` = bit v of arg4 (`0x182 | 0x181`: release or kill). The filter resets its state when bit v of arg3 is set. The amp envelope (`FUN_40001476`) takes start from arg3 (with AENR set, it goes to a declick state 5), release from arg4 (state 4 when MODE is 1), and kill from arg5 = `0x1a8` (kill or mute: state 6, fast ramp).

### 3. Velocity

**[V]** The `0x170` copy, the descriptor range and the missing call site and pointer of `FUN_400024e0` are verified; the upstream encoding of event velocity is **[O]**. The velocity of a note is the event velocity at `0x170 + 2v`, scale `1..127 << 8` (descriptor 'Trig Velocity': min 256, max 32512, default 25600 = 100 << 8), the same scale as `dk_voice_in.velocity` (`0 .. 127 << 8`). AMP `+0x6e` (frame `0xe2`) is **not** velocity: it is index 41, AMP HOLD. The stock voice does not read `0x170` either: its only reader `FUN_400024e0` (a per-voice gain, `v * 0x2040000`) has no caller, no pointer and no data reference in the peer image (refscan, 97.9 % coverage) **[D]**, so it is dead code or reached by a path the scan misses (**[O]**). MAIN applies velocity itself: `FUN_40097b74` runs the per-track modulation matrix at state `+0x754 + 0x7c*t` with the velocity as a source, which adds `velocity * amount` to up to four record indices before the frame is built. So a stock voice sees velocity only as changes in its knob, filter or AMP words. A digikit voice host passes `0x170 + 2v` as `velocity` and gets the same value the matrix sees.

### 4. Pitch

**[C]** **[V]** `0x188 + 4v` is **not** pitch. `FUN_40095734(rec + 0x52, keytrack, note, v)` computes `FILTER FREQ` (index 28, `rec + 0x54`) `<< 16` plus keytrack times `(note - 48)` plus `(ENV depth - 0x4000)` times the filter envelope state `0x43bdd0a0 + 12v`, clamped to `0..0x7f000000`; the peer's filter `FUN_400019d6` indexes its coefficient tables with `param_3 >> 0x15` (and `0x7f000000` is note 127). Q31 `0x7f000000` = 127 << 24, so semitones << 8 = `value >> 16`. The earlier reading "final pitch to the sample kernel" was wrong: `FUN_400019d6` is the per-voice filter. The stock filter runs after the machine renderer on every voice buffer (`0x80003840 + 0x80*v`), so a digikit renderer's output is filtered and enveloped by the stock filter and amp unless the host bypasses them.

**[V]** The note formula, the `FUN_40002596` pitch sum and the `FUN_40006968` constants are verified (`(note >> 8) + (TUNE - 0x4000)` holds up to the per-machine offset: a convention, not a stock identity); that `FUN_40006968` belongs to type 0 is **[O]**. The note that a machine renders comes from `0x150 + 4v` (Q16: `0x7f0000` = 127; the peer clamps to `0..0x7f0000`). Machine pitch is `note + TUNE term` in `FUN_40002596`: `note + voice[+0x40] + voice[+0x44] * (u16 record[+0x24] << 16)`, with `voice[+0x44] = 0x800000`, so the TUNE term is `TUNE / 256` semitones in Q16 (TUNE in 1/256 semitone) and `voice[+0x40]` is a per-machine offset (BD MODERN: `-0x580000` = -88, so `TUNE = 0x4000` gives -24 semitones). Conversion to the `dk_voice_in` convention (`semitones << 8`, tune added; `sdk/include/dk/gen/machine.h`):

```text
pitch = (u32 @ 0x150 + 4v) >> 8   +   (i16(TUNE word 1) - 0x4000)
```

TUNE has default `0x4000`, so the second term is 0 at default and `+-0x1800` (+-24 semitones) at the range ends. The per-machine offsets of the other machines (`voice[+0x40]`) were not read; a digikit voice owns its octave. **[O]**. For comparison, on DT2 the adapter reads a frame halfword `note << 8` per voice (`runtime/platform/dsp-voice/build/gen/adapter-dt2.inc`: `pitch_hw`) and folds the stock tune in; Syntakt has the note as a u32 in Q16 and the tune as a separate word.

## What a digikit peer voice host needs (port data)

For each of the 8 digital voices, from the peer copy at `0x80008000` (peer window address 0):

- machine type: byte at `0x14*v` (word 0 high byte); the host owns lane selection by this byte (class table `0x40014950`, call table `0x40014920` / `0x400148f0`, voice state `0x80000000 + 0x708*v`, buffer `0x80003840 + 0x80*v`)
- knobs: the eight indices of the table above, at frame words `idx - 17` (`0x14*v + 2*(idx-17)`), word 5 inverted (`0x7f00 - w`) unless the type is 0x25 or 0x2c; TUNE = word 1
- gate: word 7 (`0x14*v + 0xe`)
- note: u32 at `0x150 + 4v`; velocity: u16 at `0x170 + 2v`
- masks: `0x180` start, `0x181` release, `0x183` kill (u16 at `0x182`), `0x1a8` kill or mute
- only if the host replaces the stock filter or amp: `0xa0 + 8v` (FILTER), `0xe0 + 0xe*v` (AMP), `0x188 + 4v` (cutoff)

## Open

- **[O]** Type id to machine name binding for 36, 37, 38 and 44 (names above come from the descriptor short names and the manual order).
- **[O]** The Syntakt builder's mirror index for reserved parameter rows (slot_base 25 would hit the filter words).
- **[O]** The per-machine pitch offset (`voice[+0x40]`) for machines other than BD MODERN.
- **[O]** Whether `FUN_400024e0` is reachable (velocity gain); role of `0x184`; the per-track keytrack byte at state `+0x7cd + 0x7c*t`; bytes `0x1a9..0x1af`.
- **[O]** Rows and claims not marked **[V]** need a second-agent check against image bytes. Not checked: the boot-built machine table at `0x41b9fc0c` (knob order confirmed by names only).

**[C]** Finding 178: the frame words are the working copy of a knob (slewed, plus mod matrix and LFOs, every tick), not the stored knob value; the stored value is in the sound object.

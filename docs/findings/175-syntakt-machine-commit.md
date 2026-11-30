# Syntakt machine commit and type ranges

Syntakt OS 1.42 (`st-1.42`, MAIN_OS image `1a9723b1...`). Static reading only (fw.py dossier, decomp, disasm, emit-rule; table bytes read from `out/sections/.../section_3_MAIN_OS.bin`); no emulator run. Marks: **[V]** verified by a second agent against the image bytes (MAIN_OS section, load base 0x40000400), **[D]** read once, **[C]** corrects the first reading, **[O]** open. Claims not listed as checked stay **[D]**.

Question: does the Syntakt have the DT2/DN2 `cf.machine.fn.set_kit` (finding 150), and what does a deterministic `setMachine` need?

## 1. The commit routine: it exists and has the DT2 shape

- **Wrapper `0x4000f7be`** (size 280, strict hash `6d4f976da827d1dae4e7f95031efe04e`, unique on the image; Ghidra name `KitActiveSettingsChangedInfo::ctor_dtor`, the same name and size as DT2 0x40036798). Args `(KitActive *k, i32 track, i32 type, i8 flag4, i8 flag5)`, returns 1. **[V]** (size 280, hash unique, `emit-rule` gives the same `cf_func` offset 0 len 4 shape as the DT2/DN2 rules)
  - Type `0x23` (35, MIDI) calls `FUN_400a5780(track, 0x7fff)` and sets bit `track` in the 16-bit mask at KitActive data `+0x1550` (data reached through `k` vfunc 0x34); every other type clears the bit. On DT2 the special type is 5 and the mask sits at `+0x552e`. **[V]** for the Syntakt side (type 0x23, `+0x1550`, set/clear), **[D]** for the DT2 values.
  - It clamps track to 0..11 **inline** (**[C]**: not through `FUN_4000f04c`; the stride is `t*0x400 - t*0x40 = 0x3c0`) and calls the setter `0x40025594` on `k + 0x6c + t*0x3c0` (the unclamped track is passed on as an argument). If the mask changed it calls `FUN_4000f772` and notifies through vfunc 0x50 with the object at `0x401c33e8`. **[V]** (the observer walk range `k+0x60..k+0x64` was not checked, **[D]**)
- **Setter `0x40025594`** (size 410 **[C]**, not ~370; `(track object *, i32 type, i32 track, i8 flag)`), the counterpart of DT2 `FUN_40051712`. **[D]**
  - Returns 0 if the track object's vfunc 0x28 (get sound) returns 0. Permit check `FUN_400a64f2(type, FUN_400a657e(track))` returns 0 when it fails (see 2). **[V]**
  - If the project mode `FUN_4002151e` is not 2: writes the new byte at **sound `+0xa2`** (`*(char *)(sound + 0xa2) = type`, the DT2 offset), and on a change builds `SoundParamChangedInfo(obj, 1)`, calls `KitActiveDoNothingChangedInfo::ctor_dtor` with 2 and 3, then vfunc 0x10 with 0. When the mode is 2 it skips the write and goes to the send only if flag != 0. **[V]** (**[C]** addition: in the not-2 path the send also needs `FUN_4002151e` nonzero; with it 0 nothing is sent. The function returns 1 in every path that passes the permit check.)
  - Send (flag != 0): mode `FUN_4002149a` 0 sends parameter `0xe7` with `type << 7` (`FUN_401068c0`), mode 1 sends `(0xf, type)` (`FUN_40106878`). **[V]** DT2 sends `0xea`: **[D]**
- **Callers of the wrapper (9 sites)** include the chooser path below, `FUN_4000f8d6` (a variant taking a kit slot), `FUN_4001c262`, `FUN_40045510` (passes type 0x23, track, flag4 0) and `FUN_400455ba` (type from `FUN_400a6522(track)`, the per-track default table; kit reset or load). These are view handlers and kit code; no caller takes a lock before the call. The task is not shown by the call graph. **[O]** (the DT2 setup call from the module's UI-task tick works the same way; same code shape makes the Syntakt call from the UI task the natural, unverified test.)
- The chooser: list view `MachineListView` (vtable `0x401c7758`). Its commit is `FUN_4002f346(view, 1)` (existing anchor `cf.machine.site.peer_picker.confirm`), which calls the wrapper with `(this+0xb0 = KitActive, this+0x200 = track, this+0x1cc = type, 1, 1)` at `0x4002f3dc`, then shows the type name (`FUN_400a6704(type)`) in a bar. **[V]** for the commit and the wrapper call at `0x4002f3dc` with `(this+0xb0, this+0x200, this+0x1cc, 1, 1)`. The movement callback `0x40031242` (anchor `peer_picker.move`) computes the neighbouring type (`FUN_400265c4(track object, delta, track, current type)` over the permitted list) and also commits it through the wrapper at `0x4003129e` with `(1,1)`, so the list changes the machine as it scrolls. **[D]**
- The readback `0x400249ce` (type byte `sound+0xa2`, -1 without sound) is the same read the chooser uses for the current type. **[D]**

Shape against DT2: same argument list, same 0x3c0 track stride and 0x6c base, same `+0xa2` type byte, same mask idea and 280-byte size; differences are the 12 tracks, special type 0x23, mask at data `+0x1550`, send parameter `0xe7`. **[V]** for the Syntakt side; the DT2 side was not re-read, **[D]**.

## 2. Type range and track count

- The type id is the index into the 45-entry name table `0x4022b228` (two pointers per id: long name, short name) and the permit table `0x4022cbda` (4 bytes per id; the first u16 is a bitmask over track classes). Every stock function bounds the type at `< 0x2d` (45): `FUN_400a64f2` (permit, checked), `FUN_400a6704` (name; returns an error string above), the list builder `FUN_400264b6` (loops 0..0x2c) (the last two not re-read, **[D]**). **[V]** for tables and the permit bound; the table entries are 8 bytes (two pointers) and 4 bytes (u16 mask, then a u16 not used by the permit check).
- Tracks: 12. The clamp is `0..0xb`, and `track_type` answers -1 for track 12. Track class table `0x4022cc8c` (`FUN_400a657e`, u32 per track, returns -1 above 11): tracks 0..7 are classes 4..11, tracks 8..11 are classes 0..3. **[V]**
- **Digital machines** (permit mask `0xff0`, classes 4..11, i.e. tracks 0..7): ids 0 BD MODERN, 1 SD BASIC, 2 CY ALLOY, 3 PC CARBON, 4 SY TONE, 5 SY CHORD, 6 SD VINTAGE, 7 CP VINTAGE, 36 SY TOY, 37 SY BITS, 38 SY SWARM, 44 SP TWINSHOT: 12 types, matching finding 173's peer class table (0-7, 36, 37, 38, 44). **[V]** (names and masks read from the tables; finding 173 not re-read)
- **Analog machines** (classes 0..3, tracks 8..11): ids 8..20, 22..34, 39..43; masks `0x007` (classes 0..2) for 8..20 and 39..42, `0x008` (class 3 only) for 22..31 and 43 (**[C]**: id 31 HH BASIC is `0x008`, not `0x00f`), `0x00f` for 32..34 (UT NOISE, UT IMPULSE, DISABLE). Id 21 (CP CLASSIC) is permitted nowhere. **[V]**
- Id 35 MIDI: permit mask `0xfff` (all 12 tracks), the special type of the wrapper. **[V]**
- Default type per track (table `0x4022cb78`, u32 per track, -1 above 11 in `FUN_400a6522`): 0, 6, 7, 2, 4, 5, 37, 36 | 8, 15, 20, 30. **[V]**
- Run-time (digikit) types: none exist in the stock tables. Any type `>= 45` fails the permit check in the setter (returns 0, nothing written; **[V]**), is not in the picker list, and has no name. The peer reads the type byte as `(i8)0x80002f50[v] << 8` and maps only the 12 digital ids to classes. The picker offers the digikit lane as a menu row that is not a stock kit value (finding 170), so there is no run-time id in the kit. **[D]** What an ST profile means by `dyn_type_first` is **[O]**: it must be `>= 45` if a type is ever written to the kit, and the permit, name and descriptor tables (`0x41b9fc0c`, 82 entries) have to accept it.

## 3. Readback

- `cf.project.fn.track_type` = `0x4000f692` (size 88, hash `f7397b41ff55f42ea0c66bf04fcf25cd`, mark O in `ports/st-1.42.toml`): `(kit, track)`; returns -1 for track 12; returns 0x23 if bit `track` is set in the +0x1550 mask (`FUN_4000f5ae`); otherwise clamps the track to 0..11 and tail-calls `0x400249ce`, which returns the signed byte at sound+0xa2 or -1 when the track has no sound. **[V]** for 0x4000f692 (hash not recomputed; size 88 unchecked) and the clamp; the body of `0x400249ce` beyond its vfunc 0x28 null test was not read, **[D]**
- Verdict: it returns the stock ids above for each of tracks 0..11, and 35 for MIDI tracks. The `dkfw::project::track_type` readback of SETUP_DONE therefore works. A track above 12 clamps to track 11, not -1 (a negative track clamps to 0). **[V]**

## 4. The "Confirm? Y/N" bar

- String `0x4024d910` is used by `FUN_4002f2ae` (anchor `peer_picker.stock_select`), a `MachineListView` method called each time the list is rebuilt (`FUN_40030f06 @0x40031052`) or the type changes. It stores the type at `this+0x1cc`, selects the row, and draws the bar only when `FUN_400205f8(this+0xac)` is not 1 (a project setting, values 0..2), the type differs from `this+0x1b4` (the type when the list opened) and the revert callback at `this+0x1e4` is set. **[V]** (the callers `0x40031052` and the setting values 0..2 were not checked)
- Keys (`MachineListView::vfunc_2`, `0x4002fdf0`; key id is the event word `+0xc`; Syntakt ids per finding 153): id 12 = YES with the press bit (word `+0x10` bit 4) calls `FUN_4002f346(view, 1)`, the commit above. Id 13 = NO, and id 0x14 (a key with word bits 1 and 2 clear) call `FUN_4002f346(view, 0)`, which runs the revert callback with the opening type (`this+0x1b4`) and closes. Ids 14 and 15 step the list by -1 and +1 through the move callback at `this+0x1f4` (`0x40031242`). **[V]** for the key switch (id 0x14 also needs the press bit set and bits 1 and 2 clear; bit meanings stay **[O]**); the move callback body was not read.
- What the bar needs to commit: the YES key reaches `vfunc_2` with the press bit set, and `this+0x1cc` holds a stock type `< 45` that the permit table allows on the track's class. A type outside that range is refused in the setter and nothing is written.
- Why a digikit menu choice did not take: the peer picker's confirm hook takes the stock cancel path on a peer selection (finding 170, `peer_picker.confirm` doc), so by design no stock type is committed and the stock kit keeps its old machine; the lane binds in the peer instead. A commit through the stock wrapper cannot select it. **[D]**; whether the observed failure was this or a lost key is **[O]**.

## What a port rule needs

Anchor `cf.machine.fn.set_kit`, signature `i32 (u32 kit, i32 track, i32 ty, i32 flag4, i32 flag5)` as for DT2/DN2 (a one-line `rule.st`):

```toml
rule.st = { kind = "cf_func", hash = "6d4f976da827d1dae4e7f95031efe04e", offset = 0x0, len = 4, mark = "O" }   # 0x4000f7be, unique
```

(`tools.firmware.catalog emit-rule st-1.42 0x4000f7be`: the rule resolves to 0x4000f7be; `len = 4` as the DT2 and DN2 rules.) Profile values for ST: `tracks = 12`; `stock_machine_types` does not fit a contiguous count (ids 0..44, 12 digital ids 0-7, 36, 37, 38, 44 on tracks 0..7; analog ids elsewhere), so `setMachine` tests should use the digital ids on tracks 0..7; `dyn_type_first >= 45` and `dyn_types = 0` until a run-time type exists. The track object stride and base (`0x6c + t*0x3c0`) match the DT2 code in `RealPlatform::set_track_type`, and `dkfw::project::track_type` already resolves on st. Existing hash-resolved anchors for the picker (`0x4002f2ae`, `0x4002f346`, `0x40031052`, `0x40031242`) agree with the call chain above.

## Open

- **[O]** The task that runs the chooser and the other callers (UI task assumed). No lock is taken.
- **[O]** Parameter `0xe7` and `0xf` as a send target, and what the peer does with it.
- **[O]** Meaning of the +0x1550 mask beyond type 0x23, `FUN_400a5780`, and the project setting behind `FUN_400205f8` (confirm mode).
- **[O]** Key id 0x14 and bits 1, 2 of event word `+0x10`.

**[C]** Superseded in part by finding 177: run-time types 64..71 are registered (permit row, name, list row), so "types >= 45 are refused" holds only for stock tables and the analog tracks; `dyn_type_first` is 64. The picker path of this finding is removed.

# Syntakt 1.42: the stock project flow facts for Workbench

Marks: **[D]** read once in the image (disassembly compared with DT2 1.17), **[O]** open. Context: [finding 168](168-project-flow-observability.md) (the flow), `packages/workbench-core/src/data/device-facts/project-flow.toml` (`[st."1.42"]`).

## Result

The stock project menus of Syntakt 1.42 are the DT2 1.17 code with other addresses. Every offset the flow reads equals DT2's; only the addresses and the slot table start differ. **[D]**, not yet read on a device or the emulator.

| Fact | Syntakt 1.42 | Evidence |
| --- | --- | --- |
| Transport words | 0x43bd83bc, 0x43bd8424 | `cf.project.fn.transport_state` 0x4008b838: `move.l (0x43bd8424),D0; or.l (0x43bd83bc),D0` (DT2 0x400d688a, same shape) |
| Current slot byte | 0x40653441 | port value `cf.project.value.slot_byte` |
| MmcFs pointer | u32 at 0x444e239c | getter `std::_Sp_counted_ptr<MmcFs*>` 0x4016f292: `tst.l (0x444e239c)` first (DT2 0x4019dbda, `tst.l (0x44f37100)`) |
| Slot table | record at MmcFs + **0xc**, 129 entries, stride 0x1c, name at +8, 16 bytes | port value `cf.project.value.rec_base` (0xc; 0x10 on DT2 and DN2); accessor 0x401104fe: `cmpi #0x80`, `(index * 0x1c) + 0xc` byte (DT2 0x4012ef2e: `+0x10`); listing refresh 0x40110952 copies "ERROR" to `0x14(A2,idx*0x1c)` = 0xc + 8 (DT2 0x4012f2fa: 0x18 = 0x10 + 8) |
| PROJECT submenu | 3 rows | `ProjectMenuView` constructor 0x401855d4 builds three MenuItems, labels LOAD PROJECT, SAVE PROJECT AS, MANAGE PROJECTS |
| SETTINGS rows | PROJECT first, then SONG, PATTERN, MIDI CONFIG, SYSEX DUMP, AUDIO ROUTING, **GLOBAL FX MIX**, OUTBOX 8, PERSONALIZE, SYSTEM | `DiddySettingsMenu` rebuild 0x4005ed72; DT2 0x400a5b04 has the same rows without GLOBAL FX MIX. The flow selects PROJECT by label |
| Menu layout | view at Menu + 0x38, items +4/+8, selected +0x10 | offset_to_top -56 of the menu vtables; `Menu::ctor_dtor` (188 bytes) and `MenuItem::ctor_dtor` (172) equal DT2's; item count getter 0x400f98a4 is `(end - begin) >> 3` |
| ConfirmWindow, PopupWindow | lines at +0x50/+0x54 and +0x4c/+0x50 | `ConfirmWindow::ctor_dtor` (342 bytes) and `PopupWindow::vfunc_19` (276) disassemble to the same offsets as DT2 |
| List kind, callback | observer + 0x538, callback word + 0x544 | `ProjectManager::ctor_dtor` 0x40059d36 stores 0x570, 0x574, 0x584 like DT2; `vfunc_40` tests `0x570(A2)` |
| Texts | identical | "ANY CHANGES WILL BE LOST.", "PROCEED WITH LOADING? Y/N", "BEFORE LOADING? Y/N", "SAVE ALL PATTERNS AND", "OVERWRITE '%.16s'?", LOAD OK, SAVE OK, LOAD ERROR, SAVE ERROR, SUCCESS!, WRITE PROTECTED |
| View class words (vtable + 8) | main 0x401c849c, help bubble 0x402374f0, popup 0x4024182c, SETTINGS 0x401d0db0, PROJECT 0x401d0c64, lists 0x401d07c4, name editor 0x40241510, confirm 0x40240cb4, progress 0x402418e4 | `vtables` table; the same query on DT2 1.17 returns the facts of project-flow.toml exactly (0x401f7ac0, 0x40216f14, 0x4021d8c8, 0x40203c74, 0x40203b28, 0x40203694, 0x4021d5ac, 0x4021cd50, 0x4021d980). `ProjectMenuView` stores 0x401d0c64 in its constructor |

## Keys

The flows press FUNC, SETTINGS, YES, NO, UP, DOWN, STOP, AMP and FX. `devices/syntakt.toml [input.keys]` has all nine (SETTINGS 6, FX 7, YES 12, NO 13, UP 14, DOWN 15, STOP 11, AMP 22, FUNC 2).

## Ports

The port files hold the current slot byte (`cf.project.value.slot_byte`), the slot table start (`cf.project.value.rec_base`), the MmcFs getter (`cf.project.fn.mmcfs`, with a Syntakt rule) and the transport function; they do not hold the MmcFs pointer (an operand inside the getter) or the view classes. `project-flow.toml` keeps copies because the Workbench is a browser bundle that reads no port file (the ports are large, per-firmware and generated): `tools/nx/project-flow-ports.mjs` checks the slot byte and the slot table offset against the ports.

# Syntakt 1.42 run-time machine registration

Marks: **[V]** verified against image bytes by a second agent, **[D]** measured or read once, **[O]** open, **[C]** corrects an earlier claim. Image: `firmware/Syntakt_OS1.42.syx` (st-1.42). Code: `runtime/platform/rows` (`src/cf/st/`, `module.toml`, `types.toml`), `ports/fw/machine.toml`, `devices/syntakt.toml`.

## Claims

- **[V]** Registration mirrors DT2 and DN2. A card-loaded machine takes a run-time type id from 64 to 71 (`dynamic_first 64`, 8 types of the reservation); the 45 stock ids 0..44 and the gap 45..63 stay. Id 45 is track 12's pseudo-type and the parameter owners 45..62 are taken, which is why the run-time range starts at 64.
- **[V]** The type-indexed tables are copied by `core/rows` to 72 rows each (stock 0..44, gap 45..63 with permit 0 and empty names, run-time 64..71): names 8 B per type, permit 4 B, the byte table, the page map 132 B (gap rows copy the row of type 34). Thirty-two code sites and four tables are declared; every site resolves by hash on st-1.42, as do the type bounds, the list builder's buffer sizes and each table operand. The machine descriptor reader and the three reverse maps need no hook: the registry answers the first and the RAM tables the others once their bounds are raised.
- **[V]** The parameter table (52 B per row) has 505 stock rows. Fifty-six references address the table's first rows and 59 clamp bounds limit the row index; all are patched to a copy in `cf.expansion` of 521 rows (505 plus 16 run-time rows, as DT2), filled by `core/expansion`'s loader at reset before any reader runs. Nine references that fix a later stock row stay on the flash table. The loops over the stock rows and two value-class clamps are not references.
- **[D]** Three boot-built RAM tables move to the expansion bss (`machine-ram.s`) with the clear size raised; each of their references and the clear size carry `expect_sha256` of the stock bytes. The anchor of `ref_ram_a` is the immediate of `pea.l` (offset 0x5c, 0x400a5f20), not the opcode word 0x400a5f1e: on the opcode the table pointer overwrote it and the boot died at vector 4. Fixed with the guard.
- **[V]** Hooks (`hooks.s`, `value-class.s`): the second value-class reader (`value_class_b`) and the first map a run-time code to its template's row; the gain table index clamp (an id past the table reads entry 0); the analog-track type-store guard at 0x400a3164 (tracks 8 to 11 never take a type of 64 or more; the store is skipped). **[D]** The guard is covered by the device test only (SETUP of SHOT on track 9 answers -53 and the sound object is unchanged); no host or assembly case reaches it.
- **[D]** The knob fallback hook and the reverse-map hooks proved unnecessary and were dropped.
- **[D]** Three fixes found on the device: a device object with run-time types and no DSP bit read as invalid, so every store command answered `E_NOSTORE` (`dev.rs`; the check keeps magic, version, size and MACHINE_ROWS); the Syntakt reserved 64 parameter rows against the contract maximum of 16 (now 16, as DT2 and DN2); `dkrt_blocks` was gated on the SHARC bit.

## Corrections

- **[C]** Finding 175: "any type >= 45 fails the permit check ... is not in the picker list" describes the stock tables only. With registration a run-time type has a permit row (equal to its clone's, no analog class), a name and a list row, and is accepted on digital tracks. The analog tracks refuse it (above).
- **[C]** Finding 170: the peer picker (menu row, generation-checked lane bind, restore on unload) is removed (`190d870f1`). A run-time machine is chosen in the stock machine list like a stock one.
- **[C]** Finding 175's open question what `dyn_type_first` means for ST: it is 64.

## Open

- **[D]** Capacity: 8 run-time types, but 16 parameter rows shared by all loaded run-time machines (`sdk/sdk.toml` `[limits.max] param_rows = 16`, the same contract maximum as DT2 and DN2). Two machines with eight parameters each fill it; raising it is a cross-device decision, not a Syntakt one.

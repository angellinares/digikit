# Ledger: the Python scenario `menu-dkrun-pluck` is ported to TypeScript

Deleted: `modules/machine/digikit/pluck/tests/scenarios/menu-dkrun-pluck.toml`, `tests/digikit/test_menu_dt2.py`, `tests/digikit/test_menu_dn2.py`, and in `tools/patchkit/pk_digikit_scen.py` the kind `menu` (`run_menu`, `run_dkrun`, `check_memory_page`, `memory_rows`). `tools/device/dkrun.py` stays (its own tests: `tests/digikit/test_dkrun.py`). Status: the device targets below have to pass on both devices before this lands.

Line format: `Python assertion | -> TypeScript test` or `KEPT` or `DROPPED: reason`.

| Python assertion | Test |
| --- | --- |
| the first boot has no module | KEPT: `runtime/core/tests/boot/boot-restart.device.test.ts` (count 0, loaded 0, safe 0, seq 1) |
| the boot after the install loaded the whole set (results 0, safe 0) | KEPT: `boot-restart.device.test.ts` (loaded, results 0); also `select-usb.device.test.ts` (MOD_LOAD of every module) |
| the record in use holds the ticked modules (over USB, `dkrun` SELECT) | `runtime/core/tests/boot/select-usb.device.test.ts` "SELECT over USB writes the selected modules as the record, and the next boot loads them": `dk.select`, the record before and after the restart is exactly the selected paths |
| A4/A5: the restart (`dkrun` RESTART) loads the set | same test: `h.restart`, then `listen({ fromBoot: true })` and `untilModulesActive` (MOD_LOAD; the fixture `test/c-demo` has no DSP part, so no SHARC; the DSP ack is proven by boot-restart and the machine tests) |
| the machine is in the list, the voice row is claimed | KEPT: `boot-restart.device.test.ts` (voice rows with the assigned types); the machine list is `runtime/core/tests/machines/` |
| A12/A13: the MEMORY page rows equal the CAPACITY reply, DSP row included | `runtime/apps/digikit-menu/tests/memory-page.device.test.ts`: `MENU_MEM` / `MENU_MEM_N` against `memoryRows(dk.capacity())` (`memory-rows.ts`) |
| A12/A13: MACH and PARAM show the loaded machine | same test: MACHINE_ROWS and PARAM_ROWS used >= 1, and the page rows show those figures |
| the run-time note is audible | DROPPED: pluck's audio is owned by its own rig tests |
| `dkrun` runtime version, a second run uploads nothing | DROPPED: checks of the Python tool (`tests/digikit/test_dkrun.py`) |

Device fixtures: `test/c-demo` for select-usb (DSP zero), `test/sine` for memory-page, not pluck. Nx targets that prove the port: `core/runtime-boot-tests:test-device--select-usb--dn2` and `--dt2`; `core/digikit-menu:test-device--memory-page--dn2` and `--dt2`.

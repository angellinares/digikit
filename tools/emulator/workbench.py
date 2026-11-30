"""`mise run wb`: the development launch of the desktop Workbench (Tauri dev with Vite hot reload).

This sets build and run-time environment only (PGO flags and target dir, core libraries, fast tiers) and then replaces itself
with `tauri dev`. It never passes app flags: the arguments after `--` go straight to the app. `native_emu.py` remains the
launcher of `wb:app` (the production-mode build), the daemon, PGO training and the scenarios.
"""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys

from tools.emulator import digi_env, emulator_config, native_pgo, native_target

ROOT = digi_env.ROOT
FEATURES = "repo-modules,sharc,play,cf-profile"
PROFILE_VARIANT = "cfprof"
MARKER = ROOT / "out" / "native" / "run" / "wb-assets.pending"
LOG = ROOT / "out" / "native" / "run" / "wb-assets.log"
USABLE = ("ok", "partial", "stale")
STALE_DETAIL = "profile partly stale: retrain with `mise run perf:pgo`"


def pgo_decision(
    status: str,
    detail: str,
    profile: str | None,
    env: dict[str, str],
    plain_target: str,
) -> tuple[dict[str, str], str, str | None]:
    """(env to add, cargo target dir, --target triple or None) for the profile state. A usable profile
    (ok, partial or stale, with its file present) gives the PGO build; anything else the plain build in PLAIN_TARGET."""
    if status in USABLE and profile and pathlib.Path(profile).exists():
        plan = native_pgo.plan_for(profile, env, native_pgo.BOTH)
        target = plan.cargo_args[plan.cargo_args.index("--target-dir") + 1]
        return dict(plan.env), target, native_pgo.TRIPLE
    return {}, plain_target, None


def pgo_report(status: str, detail: str) -> dict[str, str]:
    """DIGI_PGO_STATUS and DIGI_PGO_DETAIL as the UI reads them (pgo-warning.ts); silent when PGO is off."""
    if status == "off":
        return {}
    if status in ("ok", "partial"):
        return {"DIGI_PGO_STATUS": "ok", "DIGI_PGO_DETAIL": ""}
    if status == "stale":
        detail = STALE_DETAIL
    return {"DIGI_PGO_STATUS": status, "DIGI_PGO_DETAIL": detail}


def exec_argv(
    argv: list[str], target_dir: str, pgo_target: str | None
) -> tuple[list[str], bool]:
    """The `tauri dev` command line and whether the background assets build runs (`--no-assets` is removed from ARGV)."""
    assets = "--no-assets" not in argv
    user = [a for a in argv if a != "--no-assets"]
    return [
        "pnpm",
        "--filter",
        "@digi/desktop",
        "exec",
        "tauri",
        "dev",
        "--release",
        "--features",
        FEATURES,
        *(["--target", pgo_target] if pgo_target else []),
        "--",
        "--locked",
        "--no-default-features",
        "--target-dir",
        target_dir,
        "--",
        *user,
    ], assets


def profile_file(status: str, detail: str, env: dict[str, str]) -> str | None:
    """The profile file of a usable state: the path `check` reports when ok, else the shared manifest's."""
    if status == "ok":
        return detail
    if status not in USABLE:
        return None
    try:
        gen = native_pgo.device_generated(native_pgo.BOTH, env)
        return native_pgo.current_profile(
            native_pgo.BOTH, gen, native_pgo.second_generated(env)
        )
    except SystemExit:
        return None


def core_libraries(environ: dict[str, str]) -> dict[str, str]:
    """DIGI_SHARC_CORE_LIB_<DEV> for dn2 and dt2, built with a fresh profile when there is one (as `verify_build cores --pgo`).
    One failing device is a warning; both failing stop the launch."""
    from tools.devtools import core_store

    devices = ["dn2", "dt2"]
    profiles = native_pgo.fresh_profiles(devices, environ)
    libs: dict[str, str] = {}
    failed: dict[str, str] = {}
    for device in devices:
        profile = profiles.get(device)
        try:
            library = core_store.ensure_core(
                device,
                core_store.store_root(),
                resolve=(lambda d=device, p=profile: core_store.current(d, None, p))
                if profile
                else None,
            )
        except (core_store.CoreStoreError, OSError, SystemExit) as exc:
            failed[device] = str(exc)
            continue
        libs[f"DIGI_SHARC_CORE_LIB_{device.upper()}"] = str(library)
    if not libs:
        raise SystemExit(f"core library: {'; '.join(failed.values())}")
    for device, reason in failed.items():
        print(
            f"warning: {device.upper()} core library unavailable ({reason}); build with: "
            f"uv run python -m tools.devtools.verify_build cores --device {device}",
            file=sys.stderr,
        )
    return libs


def fast_tiers(env: dict[str, str]) -> None:
    """The fast tiers of both core slots, as native_emu sets them for a coupled launch with the second core
    (`set_fast_regions`, then the workbench context defaults): the region lists of each device's stock firmware under
    its slot suffix (DN2 none, DT2 `_2`), then the context's extra defaults such as SHARC_FAST_AUTO."""
    first = None
    if env.get("DIGI_EMU_FAST") != "0":
        for firmware in (
            digi_env.firmware(env),
            digi_env.ready_inputs(env, device="dt2")["firmware"],
        ):
            if firmware.is_file():
                res = digi_env.resolve_tiers(None, firmware, None, env)
                env.update(res.add)
                first = first or res
    context = digi_env.resolve_tiers(
        "workbench", digi_env.firmware(env), "", env, lists=False
    )
    env.update(context.add)
    print(emulator_config.startup_line("workbench", env, first, context), flush=True)


def building(marker: pathlib.Path) -> bool:
    """Is the background assets build of an earlier launch still running (the marker holds its pid)?"""
    try:
        os.kill(int(marker.read_text().strip()), 0)
    except (OSError, ValueError):
        return False
    return True


def start_assets(env: dict[str, str]) -> None:
    """Build patchkit wasm, ports and services in the background; the marker exists, holding the builder's pid, while it
    runs. A build still running from an earlier launch is kept rather than started twice."""
    if building(MARKER):
        print(f"assets already building in the background: {LOG}", flush=True)
        return
    LOG.parent.mkdir(parents=True, exist_ok=True)
    MARKER.write_text("")
    proc = subprocess.Popen(
        [
            "sh",
            "-c",
            'pnpm nx:pilot run @digi/desktop:wb-assets --output-style=stream > "$1" 2>&1; rm -f "$2"',
            "sh",
            str(LOG),
            str(MARKER),
        ],
        cwd=ROOT,
        env=env,
        start_new_session=True,
    )
    MARKER.write_text(str(proc.pid))
    print(f"assets building in the background: {LOG}", flush=True)


def main(argv: list[str] | None = None) -> None:
    argv = sys.argv[1:] if argv is None else argv
    env = digi_env.rust_env(dict(os.environ))
    base = dict(env)
    status, detail = native_pgo.pgo_state(base, native_pgo.BOTH)
    plain = str(native_target.target_dir("", variant=PROFILE_VARIANT))
    add, target_dir, pgo_target = pgo_decision(
        status, detail, profile_file(status, detail, base), base, plain
    )
    env.update(add)
    env["CARGO_TARGET_DIR"] = target_dir
    env.update(pgo_report(status, detail))
    print(
        f"native PGO: {status}, {'using profile' if pgo_target else 'building without PGO'}"
        + (f" ({detail})" if status not in ("ok", "off") and detail else ""),
        flush=True,
    )
    env.update(core_libraries(base))
    fast_tiers(env)
    env.setdefault("DIGI_EMU_PEER_AUDIO", "1")
    command, assets = exec_argv(argv, target_dir, pgo_target)
    if assets:
        start_assets(env)
    os.chdir(ROOT)
    os.execvpe(command[0], command, env)


if __name__ == "__main__":
    main()

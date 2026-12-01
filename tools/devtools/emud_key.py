"""Cache key and input audit of the coupled PGO `digi-emud` daemon (the Nx `daemon-<dev>` targets).

    uv run python -m tools.devtools.emud_key key   --device dt2
    uv run python -m tools.devtools.emud_key test-key --device dt2 --entry STORE_ENTRY
    uv run python -m tools.devtools.emud_key audit --device dt2 --depfile FILE [--target-dir DIR]

`key` prints a sha256 over everything the daemon build reads: the source files (SOURCE_GLOBS, content
hashes), the build recipe scripts (RECIPE_FILES), the PGO profile (content), the Rust toolchain pin, `rustc -vV` and the build flags.
`test-key` is the key of a device test that does not run patchkit (see TEST_KEY_EXCLUDED), without the files of the other devices; `verify_build daemons` writes it to dist/bytes/daemon-test-<device>.key.
The daemon holds no generated core (it loads the core library of each device, whose key is in the test key), so the
generated core is not a key input. The profile is resolved with the same calls as tools/patchkit/pk_emud_pgo.py.

`audit` reads the dependency file cargo wrote (`digi-emud.d`) and fails when it lists a file that the key does
not cover. Files under the cargo target directory (build-script OUT_DIR files, the binary) are build outputs and
allowed. Registry crates are not listed by cargo; Cargo.lock (in SOURCE_GLOBS) covers them.

The source list is fixed here (cargo metadata was not used); a crate or data file missing from it is found
by the audit, which makes the build fail instead of caching with an incomplete key.
"""

from __future__ import annotations

import argparse
import dataclasses
import fnmatch
import hashlib
import json
import os
import re
import subprocess
import sys
import tomllib
from collections.abc import Mapping, Sequence
from pathlib import Path

from tools.firmware import device as device_files

ROOT = Path(__file__).resolve().parent.parent.parent

# git pathspecs (glob magic) of the repository files cargo reads for digi-emud with sharc,play.
SOURCE_GLOBS = (
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain",
    "rust-toolchain.toml",
    ".cargo/**",
    "packages/emulator/**",
    "packages/dkaddrmap/**",
    "packages/dksharc/**",
    "packages/dkneeds/**",
    "packages/dkprof/**",
    "packages/dksample/**",
    "packages/dkupload/**",
    "packages/patchkit/**",
    # patchkit compiles in the test-source patterns (include_str! in src/build/test_source.rs), and this key reads them
    "config/test-source-patterns.json",
    "runtime/core/abi/Cargo.toml",
    "runtime/core/abi/src/**",
    "runtime/core/fit/Cargo.toml",
    "runtime/core/fit/build.rs",
    "runtime/core/fit/src/**",
    "runtime/core/sdk/Cargo.toml",
    "runtime/core/sdk/build.rs",
    "runtime/core/sdk/src/**",
    "devices/**",
    "ports/*.toml",
    "ports/fw/**",
    "tests/scenarios/*.json",
    "sdk/sdk.toml",
    "sdk/proto/**",
    "runtime/core/abi.toml",
    "tools/patchkit/toolchain/**",
    "tools/sharc_dev/sharc_core/seed_tables.py",
)

# The scripts that decide how the build runs (generated core, profile, flags, plain build).
RECIPE_FILES = (
    "tools/devtools/emud_key.py",
    "tools/devtools/verify_build.py",
    "tools/devtools/stablebin.py",
    "tools/devtools/store.py",
    "tools/emulator/digi_env.py",
    "tools/emulator/native_pgo.py",
    "tools/emulator/native_target.py",
    "tools/emulator/native_emu.py",
    "tools/patchkit/pk_emud_pgo.py",
)

MANIFEST = "packages/emulator/control/Cargo.toml"
FEATURES = "sharc,play"
BIN = "digi-emud"


@dataclasses.dataclass
class EmudInputs:
    files: dict[str, Path]  # repo-relative name -> file
    gen_dirs: dict[str, Path]  # label -> generated core directory
    profdata: Path | None
    rustc: str
    flags: dict[str, str]


def sha256_file(path: Path) -> str:
    with open(path, "rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def tree_files(folder: Path) -> dict[str, Path]:
    """Every file below FOLDER (relative posix name -> path)."""
    if not folder.is_dir():
        raise FileNotFoundError(f"generated core directory {folder} is missing")
    return {
        p.relative_to(folder).as_posix(): p for p in folder.rglob("*") if p.is_file()
    }


def key_of(inputs: EmudInputs) -> str:
    """sha256 over the canonical serialisation of INPUTS (independent of the order of the files)."""
    record = {
        "version": 1,
        "files": sorted((name, sha256_file(p)) for name, p in inputs.files.items()),
        "gen": {
            label: sorted(
                (name, sha256_file(p)) for name, p in tree_files(folder).items()
            )
            for label, folder in sorted(inputs.gen_dirs.items())
        },
        "profdata": sha256_file(inputs.profdata) if inputs.profdata else None,
        "rustc": inputs.rustc,
        "flags": dict(sorted(inputs.flags.items())),
    }
    text = json.dumps(record, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()


# The daemon part of the cache key of a device test that does not run patchkit itself (dist/bytes/daemon-test-<device>.key). It follows what
# the build read, not the source globs: the repository files in the cargo dependency file of the build (`files.txt` of the store
# entry, written by verify_build from `repo_files_of_depfile`), the registry crates of the daemon's dependency closure (`cargo tree`,
# not the whole Cargo.lock: an unrelated workspace member changes neither), the generated core, the profile, rustc and the flags. The
# patchkit sources are left out: a test result follows the patched image bytes (dist/bytes/images.sha256). So are the workspace crates the
# daemon reaches only through patchkit (`patchkit_only_dirs`, for example dksharc): their effect is in the image and pack bytes too. A crate
# the daemon also reaches by another path stays. The store key (`key_of`) is not touched.
TEST_KEY_EXCLUDED = ("packages/patchkit/", "out/")

# Test sources (config/test-source-patterns.json, the one definition; tools/nx/test-source.mjs documents its readers). The release build
# lists them in its dependency file (rustc reads a `#[cfg(test)] mod x;` file), but their content is not compiled, so an edit cannot
# change the binary: they stay out of the test key. The host test of tools/nx/test-source.mjs (`unguardedTestSources`) proves that each
# one is declared behind cfg(test).
_PATTERNS = json.loads((ROOT / "config" / "test-source-patterns.json").read_text())


def is_test_source(name: str) -> bool:
    """Whether the repository file NAME is a test source of the rule: a Rust file by name, or any file in a test directory."""
    parts = name.split("/")
    return any(d in _PATTERNS["dirs"] for d in parts[:-1]) or (
        name.endswith(".rs")
        and any(fnmatch.fnmatchcase(parts[-1], p) for p in _PATTERNS["rust_files"])
    )


# Where a test directory is a unit-test source: the top-level `tests/` holds fixtures that builds read (tools/nx/not-build-inputs.mjs TEST_ROOTS).
_TEST_ROOTS = ("packages/", "modules/", "runtime/", "services/", "ports/bindings/")


def is_not_build_input(name: str) -> bool:
    """Whether no build reads the repository file NAME: a unit-test source below a project root, Markdown or an Nx project file.
    The same files tools/nx/not-build-inputs.mjs leaves out of the Nx build inputs, so the Nx task and the store key agree."""
    return (
        name.endswith(".md")
        or name.rsplit("/", 1)[-1] == "project.json"
        or (name.startswith(_TEST_ROOTS) and is_test_source(name))
    )


def patchkit_only_dirs(root: Path = ROOT) -> tuple[str, ...]:
    """Repository directories (with a trailing slash) of the workspace crates in the daemon's dependency closure that are reached only through
    patchkit: reachable from the daemon crate with patchkit, not without it. From `cargo metadata` (normal and build edges)."""
    from tools.emulator import digi_env

    done = subprocess.run(
        ["rustup", "run", digi_env.TOOLCHAIN, "cargo", "metadata", "--format-version", "1", "--manifest-path", MANIFEST, "--features", FEATURES, "--offline", "--locked"],
        cwd=root, check=True, capture_output=True, text=True,
    )  # fmt: skip
    meta = json.loads(done.stdout)
    graph = {
        n["id"]: [
            d["pkg"]
            for d in n["deps"]
            if any(k["kind"] in (None, "build") for k in d["dep_kinds"])
        ]
        for n in meta["resolve"]["nodes"]
    }
    packages = {p["id"]: p for p in meta["packages"]}
    start = next(
        i
        for i, p in packages.items()
        if p["manifest_path"] == str((root / MANIFEST).resolve())
    )

    def reach(skip: str | None) -> set[str]:
        seen, todo = set(), [start]
        while todo:
            node = todo.pop()
            if node in seen or (skip and packages[node]["name"] == skip):
                continue
            seen.add(node)
            todo.extend(graph.get(node, []))
        return seen

    only = reach(None) - reach("patchkit")
    dirs = []
    for node in only:
        manifest = Path(packages[node]["manifest_path"])
        if manifest.is_relative_to(root.resolve()):
            rel = manifest.parent.relative_to(root.resolve()).as_posix() + "/"
            if rel != "./":
                dirs.append(rel)
    return tuple(sorted(dirs))


def repo_files_of_depfile(depfile_text: str, root: Path, target_dir: Path) -> list[str]:
    """The files of the repository (names relative to ROOT) that the build read: the dependency file entries below ROOT, outside the
    cargo target directory."""
    out_root = target_dir.resolve()
    names: set[str] = set()
    for dep in parse_depfile(depfile_text):
        path = Path(dep).resolve()
        if (
            path.is_relative_to(out_root)
            or not path.is_relative_to(root.resolve())
            or not path.is_file()
        ):
            continue
        names.add(path.relative_to(root.resolve()).as_posix())
    return sorted(names)


def backfill_files(entry: Path, root: Path = ROOT) -> bool:
    """Write `files.txt` of a store ENTRY made without it (by code that predates the test key) from its stored `depfile.d`; True when
    the entry now has one. The dependency file holds the absolute paths of the tree that built it: that tree is found from the daemon's
    own crate, and only names that exist in ROOT are kept. False (nothing written) when this cannot be done: the caller rebuilds."""
    if (entry / "files.txt").is_file():
        return True
    try:
        text = (entry / "depfile.d").read_text()
        marker = "/packages/emulator/control/"
        builder = next(
            Path(d[: d.index(marker)]) for d in parse_depfile(text) if marker in d
        )
        names = [
            n
            for n in repo_files_of_depfile(text, builder, builder / "dist")
            if (root / n).is_file() or n.startswith("out/")
        ]
        if not any(n.startswith("packages/emulator/control/") for n in names):
            return False
        tmp = entry / f".files-{os.getpid()}"
        tmp.write_text("".join(f"{n}\n" for n in names))
        os.replace(
            tmp, entry / "files.txt"
        )  # whole or not at all; another process may do the same
        return True
    except (OSError, StopIteration, ValueError):
        return False


def cargo_closure(root: Path = ROOT) -> str:
    """The crates the daemon links, `name vVERSION` per line (workspace paths removed), from `cargo tree` on the pinned toolchain."""
    from tools.emulator import digi_env

    done = subprocess.run(
        ["rustup", "run", digi_env.TOOLCHAIN, "cargo", "tree", "--manifest-path", MANIFEST, "--features", FEATURES, "--offline", "--locked", "-e", "normal,build", "--prefix", "none", "--no-dedupe",
         "--format", "{p}"],
        cwd=root, check=True, capture_output=True, text=True,
    )  # fmt: skip
    lines = {
        re.sub(r" \(.*$", "", line.strip())
        for line in done.stdout.splitlines()
        if line.strip()
    }
    return "\n".join(sorted(lines))


def non_cell_device_prefixes(
    root: Path = ROOT, keep: str | None = None
) -> tuple[str, ...]:
    """Repository file prefixes of the device files of devices without an acceptance cell (no `[acceptance]` firmware): the daemon embeds them
    (device-profile build.rs) but no test of a device with a cell observes them. With KEEP (a device short id) the prefixes are those of
    every device except KEEP: a test on KEEP observes no file of another device. Same rule as tools/nx/device-files.mjs."""
    out: list[str] = []
    for path in sorted((root / "devices").glob("*.toml")):
        t = tomllib.loads(path.read_text())
        short = t.get("device", {}).get("short")
        if not short:
            continue
        if keep is None:
            if t.get("acceptance", {}).get("firmware"):
                continue
        elif short == keep:
            continue
        stem = path.stem
        out += [
            f"devices/{stem}",
            f"devices/cf-native/{stem}-",
            f"ports/{t['device']['short']}-",
        ]
    return tuple(out)


def test_key_of(
    inputs: EmudInputs,
    names: Sequence[str],
    closure: str,
    root: Path = ROOT,
    patchkit_only: Sequence[str] = (),
    keep: str | None = None,
) -> str:
    """The test key: see the comment above. NAMES are repository files (relative to ROOT). KEEP is the device the key is for: the files
    of every other device are left out (see `non_cell_device_prefixes`); without it only the devices without a cell are."""
    record = {
        "version": 2,
        "files": sorted(
            (name, sha256_file(root / name))
            for name in names
            if not name.startswith(
                (
                    *TEST_KEY_EXCLUDED,
                    *patchkit_only,
                    *non_cell_device_prefixes(root, keep),
                )
            )
            and not is_test_source(name)
        ),
        "closure": closure,
        "gen": {
            label: sorted(
                (name, sha256_file(p)) for name, p in tree_files(folder).items()
            )
            for label, folder in sorted(inputs.gen_dirs.items())
        },
        "profdata": sha256_file(inputs.profdata) if inputs.profdata else None,
        "rustc": inputs.rustc,
        "flags": dict(sorted(inputs.flags.items())),
    }
    text = json.dumps(record, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()


def covered_paths(inputs: EmudInputs) -> set[str]:
    """Resolved paths of every file the key hashes."""
    paths = {str(p.resolve()) for p in inputs.files.values()}
    for folder in inputs.gen_dirs.values():
        paths.update(str(p.resolve()) for p in tree_files(folder).values())
    if inputs.profdata:
        paths.add(str(inputs.profdata.resolve()))
    return paths


def parse_depfile(text: str) -> list[str]:
    """The dependencies of a make-style .d file (`target: dep dep`, `\\ ` escapes a space, `\\` + newline continues)."""
    deps: list[str] = []
    for line in text.replace("\\\r\n", " ").replace("\\\n", " ").splitlines():
        cut = -1
        for i, ch in enumerate(line):
            at_separator = ch == ":" and (i + 1 == len(line) or line[i + 1] in " \t")
            if at_separator and (i == 0 or line[i - 1] != "\\"):
                cut = i
                break
        if cut < 0:
            continue
        token = ""
        i = cut + 1
        rest = line
        while i < len(rest):
            ch = rest[i]
            if ch == "\\" and i + 1 < len(rest) and rest[i + 1] == " ":
                token += " "
                i += 2
                continue
            if ch in " \t":
                if token:
                    deps.append(token)
                token = ""
            else:
                token += ch
            i += 1
        if token:
            deps.append(token)
    return list(dict.fromkeys(deps))


# The Windows verbatim path prefix, which rustc writes in a depfile.
VERBATIM = "\\\\?\\"


def audit(inputs: EmudInputs, depfile_text: str, target_dir: Path) -> list[str]:
    """The depfile entries that the key does not cover and that are no build output (empty: complete)."""
    covered = covered_paths(inputs)
    out_root = str(target_dir.resolve())
    root = str(ROOT.resolve())

    def left_out(path: str) -> bool:
        # rustc lists the file of a `#[cfg(test)] mod` in the depfile without compiling it: a test source, Markdown or Nx
        # project file is no build input (is_not_build_input), so the key leaves it out and the audit accepts it.
        return path.startswith(root + os.sep) and is_not_build_input(
            Path(path[len(root) + 1 :]).as_posix()
        )

    missing: list[str] = []
    for dep in parse_depfile(depfile_text):
        path = str(Path(dep.removeprefix(VERBATIM)).resolve())
        if path == out_root or path.startswith(out_root + os.sep) or left_out(path):
            continue
        if Path(path).is_dir():
            # A build script's rerun-if-changed on a directory: every file below it is an input.
            missing.extend(
                str(f)
                for f in sorted(Path(path).rglob("*"))
                if f.is_file()
                and str(f.resolve()) not in covered
                and not left_out(str(f.resolve()))
            )
        elif path not in covered:
            missing.append(dep)
    return missing


def repo_files(
    root: Path = ROOT, globs: Sequence[str] | None = None
) -> dict[str, Path]:
    """Files of the repository (tracked, or untracked and not ignored) that match GLOBS (default: SOURCE_GLOBS and RECIPE_FILES)."""
    specs = [f":(glob){g}" for g in (globs or (*SOURCE_GLOBS, *RECIPE_FILES))]
    done = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *specs],
        cwd=root, check=True, capture_output=True,
    )  # fmt: skip
    names = sorted(set(done.stdout.decode().split("\0")) - {""})
    # No build reads a test source, Markdown or Nx project file (tools/nx/not-build-inputs.mjs NOT_BUILD_INPUTS).
    return {
        n: root / n for n in names if not is_not_build_input(n) and (root / n).is_file()
    }


def rustc_version() -> str:
    from tools.emulator import digi_env

    done = subprocess.run(
        ["rustup", "run", digi_env.TOOLCHAIN, "rustc", "-vV"],
        check=True, capture_output=True, text=True,
    )  # fmt: skip
    return done.stdout


def inputs(device: str, environ: Mapping[str, str] | None = None) -> EmudInputs:
    """The inputs of the daemon build of DEVICE, resolved as tools/patchkit/pk_emud_pgo.py does."""
    from tools.emulator import native_pgo
    from tools.patchkit import pk_emud_pgo

    environ = os.environ if environ is None else environ
    files = repo_files()
    # The developer guide is also excluded from the Nx daemon and gate inputs.
    files.pop("packages/emulator/README.md", None)
    gen = pk_emud_pgo.generated_core(device)  # selects the profile only
    flags = {
        "device": device,
        "manifest": MANIFEST,
        "features": FEATURES,
        "triple": pk_emud_pgo.digi_env.TRIPLE,
        "profile": "release",
        "locked": "1",
        "bin": BIN,
        # digi_env reads only tools.rust from mise.toml; task edits do not affect the build.
        "toolchain": pk_emud_pgo.digi_env.TOOLCHAIN,
    }
    flags["SHARC_REGIONBENCH_SOL"] = environ.get("SHARC_REGIONBENCH_SOL", "")
    if sol := environ.get("SHARC_REGIONBENCH_SOL"):
        files["env:SHARC_REGIONBENCH_SOL"] = Path(sol)
    profile = native_pgo.current_profile(device, gen)
    profdata = Path(profile) if profile else None
    if profdata:
        flags["rustflags"] = native_pgo.profile_use_flags(
            f"<profdata sha256 {sha256_file(profdata)}>"
        )
    else:
        flags["rustflags"] = "plain"
    return EmudInputs(files, {}, profdata, rustc_version(), flags)


def key(device: str) -> str:
    return key_of(inputs(device))


def test_key(device: str, entry: Path) -> str:
    """The test key of DEVICE from the store ENTRY (its `files.txt`)."""
    names = (entry / "files.txt").read_text().split()
    return test_key_of(
        inputs(device),
        names,
        cargo_closure(),
        patchkit_only=patchkit_only_dirs(),
        keep=device,
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("key", "test-key", "audit"):
        sp = sub.add_parser(name)
        sp.add_argument("--device", required=True, choices=device_files.shorts())
    sub.choices["test-key"].add_argument(
        "--entry",
        type=Path,
        required=True,
        help="the store entry directory (holds files.txt)",
    )
    sub.choices["audit"].add_argument("--depfile", type=Path, required=True)
    sub.choices["audit"].add_argument(
        "--target-dir",
        type=Path,
        help="cargo target dir (default: the device's pgo-emud dir)",
    )
    args = ap.parse_args(argv)
    try:
        if args.cmd == "key":
            print(key(args.device))
            return 0
        if args.cmd == "test-key":
            print(test_key(args.device, args.entry))
            return 0
        from tools.patchkit import pk_emud_pgo

        target = args.target_dir or pk_emud_pgo.target_dir(args.device)
        missing = audit(inputs(args.device), args.depfile.read_text(), target)
    except (OSError, subprocess.CalledProcessError, SystemExit) as exc:
        print(f"emud_key: {exc}", file=sys.stderr)
        return 2
    if missing:
        print(f"emud_key: {len(missing)} build inputs are not in the cache key:")
        for path in missing:
            print(f"  {path}")
        return 1
    print(f"emud_key audit {args.device}: ok ({args.depfile})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

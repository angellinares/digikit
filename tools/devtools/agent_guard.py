"""A Claude Code PreToolUse hook for the Bash tool: blocks the commands that cost agents the most time.

Blocked (docs/TESTING.md, AGENTS.md "Checks"): pytest on a test directory, `--tier full`, `test:full`, `--all-affected`, a `test-device` target of
`run-many` or `affected` without `-p` projects, the merge gate (`test:all`, `gate.mjs --level all`) while `out/device-window` exists, `sleep` that adds up to over 60 s, `tail -f`, and
reading a whole Nx terminal output or run log (`cat`, `less`, `more`, `head` or `tail` of over 200 lines of `.nx/cache/terminalOutputs/*` or `out/runs/**/*.log`). A command that starts with `DIGI_GUARD=off `
passes (the coordinator, deliberately). Registered in .claude/settings.json. Stdlib only.

The hook reads one JSON object from stdin. Exit 2 with a reason on stderr blocks the command; exit 0 lets it
run. Malformed input never blocks (a hook bug must not stop work).
Text inside quotes (commit messages, echo) is not checked; `bash -c '...'` is therefore not checked either.
"""

from __future__ import annotations

import json
import re
import shlex
import subprocess
import sys
from pathlib import Path

SLEEP_RE = re.compile(r"(?<![\w-])sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?![\w.])")
SLEEP_UNIT = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}
SLEEP_LIMIT_S = 60

TAIL_FOLLOW_RE = re.compile(
    r"\btail\b[^|;&\n]*\s(?:-[a-zA-Z]*[fF][a-zA-Z]*|--follow\S*)(?=\s|$)"
)
TIER_FULL_RE = re.compile(r"--tier[ =]full\b")
FULL_TEST_RE = re.compile(r"\btest:full\b")
QUOTED_RE = re.compile(r"'[^']*'|\"(?:[^\"\\\\]|\\\\.)*\"")
# Test logs are read through `node tools/nx/failures.mjs FILE`, or a bounded head/tail/grep.
LOG_PATH_RE = re.compile(
    r"(?:^|/)\.nx/cache/terminalOutputs/|(?:^|/)out/runs/(?:.*/)?[^/]*\.log$"
)
LOG_LINES_LIMIT = 200
LOG_PAGERS = {"cat", "less", "more", "bat"}
COMMAND_SPLIT_RE = re.compile(r"\s*(?:&&|\|\||[;\n])\s*")
SEGMENT_SPLIT_RE = re.compile(r"\s*(?:&&|\|\||[;|\n])\s*")
ALL_AFFECTED_RE = re.compile(r"--all-affected\b")
# `run-many` and `affected` with a test-device target (`-t test-device`, `--targets=test-device--x--DEV`) select by the flag, not by the change.
DEVICE_TARGET_RE = re.compile(r"(?:-t|--targets?)[ =]\S*test-device")
PROJECTS_FLAG_RE = re.compile(r"(?:^|\s)(?:-p|--projects?)(?:[ =]|\s)")
MERGE_GATE_RE = re.compile(r"\btest:all\b|\bgate\.mjs\b[^|;&\n]*--level[ =]all\b")
# A marker file: while it exists a device run or audit has the machine (docs/TESTING.md "Device window").
DEVICE_WINDOW = Path("out/device-window")
GUARD_OFF_RE = re.compile(r"^\s*DIGI_GUARD=off\s")

# Options of pytest and of the test runners that take a separate value; the value is not a test path.
VALUE_OPTS = {
    "-k",
    "-m",
    "-p",
    "-c",
    "-o",
    "-n",
    "-W",
    "--rootdir",
    "--basetemp",
    "--confcutdir",
    "--junitxml",
    "--junit-xml",
    "--deselect",
    "--ignore",
    "--ignore-glob",
    "--override-ini",
    "--durations",
    "--maxfail",
    "--timeout",
    "--out",
    "--root",
    "--jobs",
    "--pytest-arg",
    "--log-file",
    "--cov",
    "--cov-report",
    "-r",
}


def runner_args(tokens: list[str]) -> list[str] | None:
    """The tokens after the test runner in one command segment, or None when it runs no test runner."""
    for i, tok in enumerate(tokens):
        prev = tokens[i - 1] if i else ""
        if tok.rsplit("/", 1)[-1] in ("pytest", "py.test") and (
            i == 0 or prev in ("-m", "run", "exec")
        ):
            return tokens[i + 1 :]
        if (
            tok == "tools.devtools.test_outcomes"
            and prev == "-m"
            and tokens[i + 1 : i + 2] == ["run"]
        ):
            return tokens[i + 2 :]
    return None


def line_count(args: list[str]) -> int | None:
    """The line count of a head or tail command: None when it has none (10 lines), a huge number when unbounded."""
    for i, arg in enumerate(args):
        value = None
        if arg in ("-n", "--lines") and i + 1 < len(args):
            value = args[i + 1]
        elif arg.startswith("--lines="):
            value = arg[8:]
        elif re.fullmatch(r"-n\S+", arg):
            value = arg[2:]
        elif re.fullmatch(r"-\d+", arg):
            value = arg[1:]
        if value is not None:
            if value.startswith("+") or not value.isdigit():
                return 10**9
            return int(value)
    return None


def log_read(command: str) -> str | None:
    """The reason to block a read of a whole test log, or None."""
    for line in COMMAND_SPLIT_RE.split(command):
        stages = []
        for stage in line.split("|"):
            try:
                tokens = shlex.split(stage)
            except ValueError:
                tokens = []
            while tokens and re.match(r"[A-Za-z_]\w*=", tokens[0]):
                tokens.pop(0)
            stages.append(tokens)
        for i, tokens in enumerate(stages):
            if not tokens:
                continue
            name = tokens[0].rsplit("/", 1)[-1]
            files = [t for t in tokens[1:] if LOG_PATH_RE.search(t)]
            if not files:
                continue
            if name in LOG_PAGERS:
                # `cat LOG | head -n 20` is bounded by the stage after it.
                bounded = False
                for later in stages[i + 1 :]:
                    if later and later[0].rsplit("/", 1)[-1] in ("head", "tail"):
                        bounded = (line_count(later[1:]) or 10) <= LOG_LINES_LIMIT
                    elif later and later[0].rsplit("/", 1)[-1] in ("grep", "rg", "wc"):
                        bounded = True
                if not bounded:
                    return (
                        f"{name} of a whole test log ({files[0]}): "
                        f"node tools/nx/failures.mjs {files[0]} prints the first failure block"
                    )
            elif name in ("head", "tail"):
                count = line_count(tokens[1:])
                if count is not None and count > LOG_LINES_LIMIT:
                    return (
                        f"{name} of over {LOG_LINES_LIMIT} lines of a test log ({files[0]}): "
                        f"node tools/nx/failures.mjs {files[0]} prints the first failure block"
                    )
    return None


def unquoted(command: str) -> str:
    return QUOTED_RE.sub("''", command)


def device_window(cwd: Path) -> Path | None:
    """The marker file of a device window: `out/device-window` of the checkout of `cwd` or of the main checkout its worktree shares."""
    roots = [cwd, *cwd.parents]
    try:
        common = subprocess.run(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()
        if common:
            roots.append(Path(common).parent)
    except (OSError, subprocess.SubprocessError):
        pass
    return next(
        (r / DEVICE_WINDOW for r in roots if (r / DEVICE_WINDOW).is_file()), None
    )


def check(command: str, cwd: Path) -> str | None:
    """The reason to block `command`, or None. The first match wins."""
    bare = unquoted(command)
    total = 0.0
    for m in SLEEP_RE.finditer(bare):
        seconds = float(m.group(1)) * SLEEP_UNIT[m.group(2)]
        if seconds > SLEEP_LIMIT_S:
            return (
                f"sleep {m.group(1)}{m.group(2)} is over 60 s: run the command in the background and wait "
                "for its completion notification, or poll with a bound (sleep 60 or less, then tail -n)"
            )
        total += seconds
    if total > SLEEP_LIMIT_S:
        return (
            f"sleep adds up to {total:g} s (over 60 s): poll with an exit condition instead, e.g. "
            "for i in $(seq 12); do grep -q DONE FILE && break; sleep 5; done; tail -n 5 FILE, "
            "or run the command in the background and wait for its completion notification"
        )
    if TAIL_FOLLOW_RE.search(bare):
        return "tail -f never exits: poll with a bound (sleep 60 or less, then tail -n)"
    if TIER_FULL_RE.search(bare):
        return (
            "--tier full runs only when Em asks for it; "
            "lanes run scoped checks, the coordinator runs mise run test"
        )
    if FULL_TEST_RE.search(bare):
        return (
            "test:full runs only when Em asks for it; "
            "lanes run scoped checks, the coordinator runs mise run test"
        )
    if ALL_AFFECTED_RE.search(bare):
        return (
            "--all-affected runs every affected device test, not the ones the change selects: "
            "run mise run test:changed and the device command it prints"
        )
    if MERGE_GATE_RE.search(bare):
        marker = device_window(cwd)
        if marker:
            return (
                f"the merge gate would start device runs while {marker} marks a device window: "
                "run node tools/nx/gate.mjs --level test, or wait until the window closes (docs/TESTING.md)"
            )
    reason = log_read(bare)
    if reason:
        return reason
    for segment in SEGMENT_SPLIT_RE.split(command):
        try:
            tokens = shlex.split(segment)
        except ValueError:
            continue
        # Leading NAME=value assignments are not part of the command.
        while tokens and re.match(r"[A-Za-z_]\w*=", tokens[0]):
            tokens.pop(0)
        if not tokens:
            continue
        if tokens[0] == "cd" and len(tokens) > 1:
            cwd = cwd / tokens[1]  # best effort; an absolute DIR replaces cwd
            continue
        if (
            ("run-many" in tokens or "affected" in tokens)
            and DEVICE_TARGET_RE.search(segment)
            and not PROJECTS_FLAG_RE.search(segment)
        ):
            return (
                "test-device targets without -p run every project that has them: "
                "name the projects (-p), or run mise run test:changed and the command it prints"
            )
        args = runner_args(tokens)
        if args is None:
            continue
        skip = False
        for arg in args:
            if skip:
                skip = False
                continue
            if arg.startswith("-"):
                skip = arg in VALUE_OPTS
                continue
            path = arg.split("::", 1)[0]
            if (cwd / path).is_dir():
                return (
                    f"pytest on a directory ({arg}) runs every file in it: "
                    "run mise run test:changed, or name the test files"
                )
    return None


def main() -> int:
    try:
        event = json.load(sys.stdin)
        if event.get("tool_name") != "Bash":
            return 0
        command = event.get("tool_input", {}).get("command")
        if not isinstance(command, str) or not command:
            return 0
        cwd = Path(event.get("cwd") or Path.cwd())
    except (ValueError, AttributeError):
        return 0
    if GUARD_OFF_RE.match(command):
        return 0
    reason = check(command, cwd)
    if reason:
        print(
            f"agent_guard: {reason} (prefix DIGI_GUARD=off only if the coordinator really means it)",
            file=sys.stderr,
        )
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

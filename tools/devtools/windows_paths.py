"""Gate check: every tracked path can be checked out on Windows.

Windows refuses a file or folder named CON, PRN, AUX, NUL, COM1-COM9 or LPT1-LPT9, with any extension and in any case
(`aux.rs` too), a name that ends in a dot or a space, and the characters < > : " | ? * and backslash. Git for Windows then
stops the whole checkout ("invalid path"), so one such file blocks every Windows clone of the repository.

Run: `uv run python -m tools.devtools.windows_paths` (exit 1 and the offending paths on failure).
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

RESERVED = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$", re.IGNORECASE)
BAD_CHARS = re.compile(r'[<>:"|?*\\]')


def windows_problem(name: str) -> str | None:
    """Why Windows refuses this one path component, or None."""
    if RESERVED.match(name):
        return "reserved device name"
    if name.endswith((".", " ")):
        return "ends in a dot or a space"
    if BAD_CHARS.search(name):
        return "character Windows does not allow"
    return None


def main() -> int:
    out = subprocess.run(
        ["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True
    ).stdout.decode("utf-8")
    bad = []
    for path in filter(None, out.split("\0")):
        for part in path.split("/"):
            why = windows_problem(part)
            if why:
                bad.append(f"{path}: {why}")
                break
    if bad:
        print("rename these paths, Windows cannot check them out:\n" + "\n".join(bad))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

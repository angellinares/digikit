"""Records the repository files a Python process reads (docs/TESTING.md "Read audit").

Active only when DIGI_READ_AUDIT=<dir> is set and this directory is on PYTHONPATH (child Python processes that
inherit both record too). Each process writes <dir>/py-<pid>.json at exit in the record format of
tools/nx/read-audit.mjs: `reads` (files opened for reading, directories listed with a trailing slash), `modules`
(the repository files of the imported modules), `procs` (programs it launched), and the Nx project and target from
NX_TASK_TARGET_PROJECT / NX_TASK_TARGET_TARGET. `node tools/nx/read-audit.mjs <dir>` compares them with the task's
inputs. Reads by programs that are not Python (patchkit, cargo, the daemons) are not seen; `procs` names them.
"""

import atexit
import json
import os
import sys

_dir = os.environ.get("DIGI_READ_AUDIT")

if _dir:
    # not realpath: out/ and firmware/ are symlinks to shared folders, and their files are repository paths here
    _root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
    _reads: set[str] = set()
    _procs: list[list[str]] = []

    def _rel(path):
        if path is None or isinstance(path, int):
            return None
        full = os.path.abspath(os.fsdecode(path))
        if full == _root or not full.startswith(_root + os.sep):
            return None
        return full[len(_root) + 1 :]

    def _hook(event, args):
        try:
            if event == "open":
                path, mode, flags = args
                if mode is not None and any(c in str(mode) for c in "wax+"):
                    return
                if flags is not None and flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT):
                    return
                rel = _rel(path)
                if rel:
                    _reads.add(rel)
            elif event == "sqlite3.connect":
                rel = _rel(args[0])  # opened by the C library, not through `open`
                if rel:
                    _reads.add(rel)
            elif event in ("os.listdir", "os.scandir"):
                rel = _rel(args[0] if args[0] is not None else ".")
                if rel:
                    _reads.add(rel + "/")
            elif event == "subprocess.Popen":
                _procs.append([str(a) for a in [args[0], *(args[1] or [])]][:8])
            elif event in ("os.exec", "os.posix_spawn"):
                _procs.append([str(args[0])])
        except Exception:
            pass

    def _write():
        modules = set()
        for module in list(sys.modules.values()):
            rel = _rel(getattr(module, "__file__", None))
            if rel and not rel.startswith((".venv/", "node_modules/")):
                modules.add(rel)
        reads = sorted(
            r
            for r in _reads
            if not r.startswith((".venv/", "node_modules/", ".git/", ".nx/"))
            and "__pycache__" not in r
            and not r.endswith(".pyc")
            and not r.startswith(os.path.relpath(os.path.abspath(_dir), _root) + "/")
        )
        os.makedirs(_dir, exist_ok=True)
        record = {
            "testFile": " ".join(sys.argv[:3]).replace(_root + "/", "")[:120],
            "project": os.environ.get("NX_TASK_TARGET_PROJECT"),
            "target": os.environ.get("NX_TASK_TARGET_TARGET"),
            "device": None,
            "reads": reads,
            "modules": sorted(modules),
            "procs": _procs,
        }
        with open(os.path.join(_dir, f"py-{os.getpid()}.json"), "w") as f:
            json.dump(record, f)

    sys.addaudithook(_hook)
    atexit.register(_write)

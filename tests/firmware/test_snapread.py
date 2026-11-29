"""Tests for tools/emulator/snapread.py: reading an emu snapshot without restoring a
Unicorn machine.

Skips (not fails) when no .snap file is present under out/snapshots/ -- those
are firmware-derived and this repo never commits them (CLAUDE.md's Rules).
"""

import glob
import os
import struct

import pytest
from support.paths import REPO_ROOT

ROOT = str(REPO_ROOT)
TOOLS = os.path.join(ROOT, "tools")

from tools.emulator.snapread import PAGE, Snapshot  # noqa: E402

_CANDIDATES = ["out/snapshots/boot60M.snap", "out/snapshots/postintro.snap"]


def _find_snapshot():
    for rel in _CANDIDATES:
        path = os.path.join(ROOT, rel)
        if os.path.exists(path):
            return path
    found = glob.glob(
        os.path.join(ROOT, "out", "snapshots", "**", "*.snap"), recursive=True
    )
    return found[0] if found else None


@pytest.fixture(scope="module")
def snap_path():
    path = _find_snapshot()
    if path is None:
        pytest.skip("no out/snapshots/*.snap present")
    return path


@pytest.mark.integration
def test_regs_are_ints_and_readable(snap_path):
    s = Snapshot(snap_path)
    regs = s.regs
    assert set(regs) == {
        "d0",
        "d1",
        "d2",
        "d3",
        "d4",
        "d5",
        "d6",
        "d7",
        "a0",
        "a1",
        "a2",
        "a3",
        "a4",
        "a5",
        "a6",
        "a7",
        "pc",
        "sr",
    }
    assert all(isinstance(v, int) for v in regs.values())
    # regs is a fresh copy each time, not a live view into the blob
    assert s.regs is not regs
    regs["pc"] = 0
    assert s.regs["pc"] == s._blob["regs"]["pc"]


@pytest.mark.integration
def test_read_matches_u32_u16_u8(snap_path):
    s = Snapshot(snap_path)
    base = s.mapped_bases[0]
    data = s.read(base, 8)
    assert data is not None and len(data) == 8
    assert s.u32(base) == struct.unpack(">I", data[:4])[0]
    assert s.u16(base) == struct.unpack(">H", data[:2])[0]
    assert s.u8(base) == data[0]


@pytest.mark.integration
def test_read_across_page_boundary(snap_path):
    """A read spanning two mapped pages must not silently truncate (the
    scratch Mem.rd this promotes did: `pg[a-base:a-base+n]` past one page's
    end just returns fewer bytes)."""
    s = Snapshot(snap_path)
    bases = s.mapped_bases
    # find two contiguous mapped pages
    contiguous = [b for b in bases if (b + PAGE) in s._mapped]
    if not contiguous:
        pytest.skip("no two contiguous mapped pages in this snapshot")
    base = contiguous[0]
    data = s.read(base + PAGE - 4, 8)
    assert data is not None
    assert len(data) == 8


@pytest.mark.integration
def test_unmapped_read_returns_none(snap_path):
    s = Snapshot(snap_path)
    mapped = s._mapped
    addr = 0x12340000
    while addr & ~(PAGE - 1) in mapped:
        addr += PAGE
    assert s.read(addr, 4) is None
    assert s.u32(addr) is None


@pytest.mark.integration
def test_tasks_returns_list_of_dicts_or_empty(snap_path):
    s = Snapshot(snap_path)
    tasks = s.tasks()
    assert isinstance(tasks, list)
    for t in tasks:
        assert {"call_site", "tcb", "entry", "prio", "stack", "stacksize"} <= t.keys()
    if len(tasks) > 1:
        prios = [t["prio"] for t in tasks if t["prio"] is not None]
        assert prios == sorted(prios)


def test_rust_dt2snp01_memory(tmp_path):
    page = bytearray(PAGE)
    page[0x10:0x14] = b"\x80\x00\x47\x04"
    blob = bytearray(b"DT2SNP01" + b"\0" * 8 + b"junk")
    blob += b"BORD" + struct.pack("<Q", 1) + struct.pack("<I", 0x800)
    for b in range(256):
        chunk = bytes(page[b * 4096 : (b + 1) * 4096])
        if any(chunk):
            blob += b"\x01" + chunk
        else:
            blob += b"\x00"
    path = tmp_path / "t.snap"
    path.write_bytes(bytes(blob))
    s = Snapshot(str(path))
    assert s.u32(0x80000010) == 0x80004704
    assert s.read(0x80000FFC, 8) == bytes(8)
    assert s.u32(0x90000000) is None

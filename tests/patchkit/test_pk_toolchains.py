"""Paths of the patch toolchains (no toolchain needed)."""

import os
from pathlib import Path

from tools.patchkit import pk_toolchains


def test_selache_bin_has_the_host_executable_name(tmp_path: Path) -> None:
    name = "selas.exe" if os.name == "nt" else "selas"
    assert (
        pk_toolchains.selache_bin("selas", tmp_path)
        == tmp_path / "target" / "release" / name
    )

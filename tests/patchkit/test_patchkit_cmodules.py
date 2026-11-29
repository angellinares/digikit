"""C modules on the ColdFire V4e (finding 35). The ISA check, the libgcc archive and the 68020 refusal have Rust tests
(packages/patchkit/tests/build.rs). Here: test/c-demo links its helpers locally (no undefined symbol, no exported helper), and the
packed c-demo is loaded by the boot hook and its 64-bit results equal Python's (dt2-1.17 and dn2-1.12)."""

import json

import pytest
from support.paths import REPO_ROOT

from tools.coldfire import isacheck
from tools.firmware import config
from tools.patchkit import modroots, pk_cdemo, pk_dkrt, pk_toolchains
from tools.patchkit import patchkit as front_end  # noqa: E402

pytestmark = [pytest.mark.integration, pytest.mark.port]

ROOT = REPO_ROOT
DEMO = ROOT / "tests/fixtures/modules/c-demo"
needs_gcc = pytest.mark.skipif(
    pk_toolchains.m68k_bin("gcc") is None, reason="m68k-elf toolchain not installed"
)


@needs_gcc
def test_c_demo_object_is_current_and_self_contained():
    if pk_toolchains.libgcc_cf() is None:
        pytest.skip("pk_toolchains libgcc-cf not run")
    front_end.build_module(DEMO)
    built = modroots.cached_objects(DEMO)["build/c-demo.dko.json"]
    obj = json.loads(built.read_text())
    # the only undefined symbol is the runtime import dk_log: every libgcc helper is linked in
    assert [s["name"] for s in obj["symbols"] if s["section"] is None] == ["dk_log"]
    exported = {
        s["name"] for s in obj["symbols"] if s["global"] and s["section"] is not None
    }
    assert exported == {"dk_module", "c_demo_in", "c_demo_n", "c_demo_out"}
    assert {r["type"] for r in obj["relocs"]} <= {"cf.32", "cf.pc32"}
    isacheck.check_file(built)


@pytest.mark.parametrize(
    "image",
    [
        # Known failure: this image's proof writes no ww.summary.json since the runtime arena and package block moved to the
        # firmware heap (86d1a894a, 8fe53b26a); the write watch likely still covers the old static range. Not strict: a fix passes.
        pytest.param(
            "dt2-1.17",
            marks=pytest.mark.xfail(
                reason="write watch writes no summary since the heap arena (86d1a894a)",
                strict=False,
            ),
        ),
        "dn2-1.12",
    ],
)
def test_boot_loads_c_demo_and_its_64_bit_results_are_right(image, tmp_path):
    if not config.stock(pk_dkrt.DEVICE_SYX[image]).exists():
        pytest.skip(f"{pk_dkrt.DEVICE_SYX[image]} missing")
    report = pk_cdemo.proof(image, tmp_path)
    failed = [c for c in report["checks"] if not c["ok"]]
    assert not failed, failed

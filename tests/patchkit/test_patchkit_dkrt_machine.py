"""Run-time machines with DSP code: the dyndsp DSP section and its reference loader have Rust tests (packages/patchkit/src/dkmdsp.rs); the
boot-time proofs are the equivalence scenarios (runtime/core/tests/machines/equiv.device.test.ts). Here: the write-watch environment."""

import json

import pytest
from support.paths import REPO_ROOT

ROOT = REPO_ROOT

from tools.patchkit import (  # noqa: E402
    pk_device,
    pk_dkrt_machine,
    pk_toolchains,
)

MODS = ROOT / "modules"
needs_selache = pytest.mark.skipif(
    pk_toolchains.selache_dir() is None, reason="SHARC+ assembler not installed"
)


@needs_selache
@pytest.mark.parametrize(
    "mod",
    ["core/dsp-link", "core/dyndsp", "test/sine"],
)
def test_runtime_watch_env_preserves_dma_holes_and_sequential_mode(
    tmp_path, monkeypatch
):
    from tools.coldfire import arena_safety

    device = "dt2"
    stage = 0x20000
    plan = tmp_path / "runtime.plan.json"
    plan.write_text(
        json.dumps(
            {
                "base": {"device": device, "version": "1.17"},
                "regions": {"cf.expansion": [0x180]},
                "symbols": {"core/runtime@0.1.0:DKRT_STAGE": stage},
            }
        )
    )
    monkeypatch.setattr(arena_safety, "expansion", lambda _image: (0x1000, 0x80000))
    env = pk_dkrt_machine.runtime_watch_env(
        plan, tmp_path / "watch.jsonl", sequential=True
    )
    stage_end = stage + pk_device.load(device)["limits"]["stage_bytes"]
    assert env["DIGI_WRITE_WATCH"] == f"0x1000-{stage:#x},{stage_end:#x}-0x80000"
    assert env["DIGI_WRITE_WATCH_ALLOW_PC"] == "0x1000-0x1180"
    assert env["DIGI_WRITE_WATCH_AFTER"] == "cacr" and env["DIGI_FLUSH_CHECK"] == "1"
    assert env["DIGI_WRITE_WATCH_SEQ"] == "1"
    assert "DIGI_WRITE_WATCH_SEQ" not in pk_dkrt_machine.runtime_watch_env(
        plan, tmp_path / "watch.jsonl"
    )

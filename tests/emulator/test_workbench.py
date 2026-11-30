"""The dev launch decides its PGO build and `tauri dev` command line without side effects."""

import pytest

from tools.emulator import native_pgo, workbench


@pytest.fixture
def profile(tmp_path, monkeypatch):
    file = tmp_path / "both.profdata"
    file.write_text("p")
    monkeypatch.setattr(native_pgo, "toolchain_rustc", lambda: "/rustc")
    return str(file)


@pytest.mark.parametrize("status", ["ok", "partial", "stale"])
def test_usable_profile_gives_pgo_build(profile, status):
    add, target, triple = workbench.pgo_decision(status, "", profile, {}, "/plain")
    assert "-Cprofile-use=" in add["RUSTFLAGS"]
    assert add["RUSTC"] == "/rustc"
    assert triple == native_pgo.TRIPLE
    assert target != "/plain"


@pytest.mark.parametrize(
    ("status", "file"),
    [("missing", "profile"), ("off", "profile"), ("skipped", "profile"), ("ok", None)],
)
def test_no_profile_gives_plain_build(profile, status, file):
    add, target, triple = workbench.pgo_decision(
        status, "", profile if file else None, {}, "/plain"
    )
    assert add == {}
    assert target == "/plain"
    assert triple is None


def test_missing_profile_file_gives_plain_build(tmp_path):
    _add, target, triple = workbench.pgo_decision(
        "ok", "", str(tmp_path / "gone"), {}, "/plain"
    )
    assert (target, triple) == ("/plain", None)


def test_stale_report_is_a_warning():
    report = workbench.pgo_report("stale", "x")
    assert report["DIGI_PGO_STATUS"] == "stale"
    assert "perf:pgo" in report["DIGI_PGO_DETAIL"]


def test_exec_argv_puts_user_args_after_second_separator():
    command, assets = workbench.exec_argv(
        ["FILE.syx", "--no-assets"], "/t", native_pgo.TRIPLE
    )
    assert assets is False
    assert command[command.index("--target") + 1] == native_pgo.TRIPLE
    first = command.index("--")
    second = command.index("--", first + 1)
    assert command[first + 1 : second] == [
        "--locked",
        "--no-default-features",
        "--target-dir",
        "/t",
    ]
    assert command[second + 1 :] == ["FILE.syx"]


def test_exec_argv_without_pgo_has_no_target():
    command, assets = workbench.exec_argv([], "/t", None)
    assert assets is True
    assert "--target" not in command

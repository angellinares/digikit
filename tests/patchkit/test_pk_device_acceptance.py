"""pk_device: which acceptance firmware a tool boots (a device with prebuilt images only has no ready snapshot)."""

from tools.patchkit import pk_device


def test_ready_firmware_is_the_acceptance_firmware_with_a_snapshot(monkeypatch):
    devices = {
        "aa": {"acceptance": {"firmware": "1.0", "ready_dir": "out/ready-aa"}},
        "bb": {"acceptance": {"firmware": "2.0"}},
        "cc": {},
    }
    monkeypatch.setattr(pk_device, "load_all", lambda *a: devices)
    assert pk_device.acceptance_firmware() == {"aa": "1.0", "bb": "2.0"}
    assert pk_device.ready_firmware() == {"aa": "1.0"}

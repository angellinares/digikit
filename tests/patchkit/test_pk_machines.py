"""core/rows support tools: the card overlay applier and the anchor rules of the framework."""

from tools.emulator import card_overlay  # noqa: E402


def record(sector: int, mask_bytes: dict[int, int]) -> bytes:
    mask = bytearray(64)
    for i in mask_bytes:
        mask[i >> 3] |= 1 << (i & 7)
    body = bytearray(512)
    for i, v in mask_bytes.items():
        body[i] = v
    return sector.to_bytes(8, "little") + bytes(mask) + bytes(body)


def test_overlay_writes_only_the_masked_bytes(tmp_path):
    base = tmp_path / "base.img"
    base.write_bytes(bytes([0xAA]) * 512 * 4)
    ov = tmp_path / "o"
    # sector 2: bytes 0 and 511 written (511 as zero: a written zero must mask the base byte)
    ov.write_bytes(record(2, {0: 0x11, 511: 0x00}))
    out = tmp_path / "out.img"
    assert card_overlay.apply(base, ov, out) == 1
    img = out.read_bytes()
    assert img[2 * 512] == 0x11 and img[2 * 512 + 511] == 0x00
    assert img[2 * 512 + 1] == 0xAA and img[0] == 0xAA and img[3 * 512] == 0xAA
    assert base.read_bytes() == bytes([0xAA]) * 512 * 4, "the base image is untouched"


def test_sound_types_joins_adjacent_sectors():
    head = card_overlay.SOUND_HEAD
    rec = bytearray(0x455)
    rec[: len(head)] = head
    rec[card_overlay.SOUND_TYPE_AT] = 7
    # the record starts 100 bytes before the end of sector 5, so the type byte is in sector 6
    blob = bytearray(1024)
    blob[412:512] = rec[:100]
    blob[512:] = (bytes(rec) + bytes(1024))[100:612]
    full = b"".join(
        (s).to_bytes(8, "little")
        + bytes([0xFF] * 64)
        + bytes(blob[(s - 5) * 512 : (s - 4) * 512])
        for s in (5, 6)
    )
    assert card_overlay.sound_types(full) == {7: 1}
    # a gap between the sectors breaks the run: the type byte is not found
    gap = full[:584] + (8).to_bytes(8, "little") + full[592:]
    assert card_overlay.sound_types(gap) == {}

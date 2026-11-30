use super::*;

/// A fake `MmcFs` of one firmware build: a byte map with one record written at the build's own base.
struct FakeFs {
    mem: [u8; 0x200 + 0x1c * 0x81],
    base: usize,
}

impl FakeFs {
    fn new(base: usize) -> FakeFs {
        FakeFs {
            mem: [0; 0x200 + 0x1c * 0x81],
            base,
        }
    }
    fn put(&mut self, slot: usize, name: &[u8], stamp: u32) {
        let r = self.base + slot * 0x1c;
        self.mem[r] = 1;
        self.mem[r + 8..r + 8 + name.len()].copy_from_slice(name);
        self.mem[r + 0x18..r + 0x1c].copy_from_slice(&stamp.to_be_bytes());
    }
    fn byte(&self) -> impl Fn(usize) -> u8 + '_ {
        |a| self.mem[a]
    }
}

fn name16(s: &[u8]) -> [u8; 16] {
    let mut n = [0u8; 16];
    n[..s.len()].copy_from_slice(s);
    n
}

#[test]
fn each_build_reads_the_record_at_its_own_base() {
    // 0x10 on the Digitakt and Digitone builds, 0xc on the Syntakt build
    for base in [0x10, 0xc] {
        let mut fs = FakeFs::new(base);
        fs.put(3, b"KICKS", 0x1234_5678);
        fs.put(0x80, b"LIVE", 7);
        let layout = ListingLayout::new(base);
        let got = layout.record(0, 3, fs.byte()).unwrap();
        assert_eq!(got.name, name16(b"KICKS"));
        assert_eq!(got.stamp, 0x1234_5678);
        assert_eq!(layout.record(0, 0x80, fs.byte()).unwrap().stamp, 7);
    }
}

#[test]
fn the_other_builds_base_reads_the_wrong_record() {
    let mut fs = FakeFs::new(0xc);
    fs.put(3, b"KICKS", 1);
    // with the Digitakt base the first byte of slot 3 is inside the previous record's stamp: nothing the service would take for this slot
    assert_ne!(
        ListingLayout::new(0x10)
            .record(0, 3, fs.byte())
            .map(|r| r.name),
        Some(name16(b"KICKS"))
    );
}

#[test]
fn a_missing_slot_and_a_slot_past_the_mirror_have_no_record() {
    let mut fs = FakeFs::new(0xc);
    fs.put(1, b"A", 1);
    let layout = ListingLayout::new(0xc);
    assert_eq!(layout.record(0, 2, fs.byte()), None);
    assert_eq!(layout.record(0, 0x81, fs.byte()), None);
}

use super::*;
use crate::memory::fake_source::Ram;

const BASE: u32 = 0x4000_0000;
const LEN: u32 = 64;

#[test]
fn a_sealed_block_checks_whole_and_its_guards_lie_outside_it() {
    let ram = Ram::at(BASE, GuardedBlock::span(LEN));
    ram.with(|| unsafe {
        let b = GuardedBlock::within(ram.base, LEN);
        b.seal();
        assert_eq!((b.base().get(), b.len()), (BASE + GUARD, LEN));
        core::ptr::write_bytes(b.base().ptr::<u8>(), 0xff, LEN as usize);
        assert_eq!(b.check(), Ok(()), "every byte of the block may be written");
    });
}

#[test]
fn a_broken_guard_is_named_by_its_end() {
    let ram = Ram::at(BASE, GuardedBlock::span(LEN));
    ram.with(|| unsafe {
        let b = GuardedBlock::within(ram.base, LEN);
        for (stray, end) in [(BASE + GUARD - 1, End::Head), (BASE, End::Head), (BASE + GUARD + LEN, End::Tail), (BASE + GUARD + LEN + GUARD - 1, End::Tail)] {
            b.seal();
            *DevAddr::new(stray).ptr::<u8>() ^= 0x01;
            assert_eq!(b.check(), Err(end), "a byte at {stray:#x}");
        }
    });
}

#[test]
fn an_empty_block_has_no_guards_to_break() {
    assert_eq!(unsafe { GuardedBlock::EMPTY.check() }, Ok(()));
}

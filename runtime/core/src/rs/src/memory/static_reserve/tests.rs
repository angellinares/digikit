use super::*;
use crate::fake_platform::address_map::AddressMap;

#[test]
fn the_reserve_gives_its_whole_block_to_a_claim_that_fits_and_nothing_to_one_that_does_not() {
    let map = AddressMap::new();
    map.map_runtime_memory();
    map.with_addresses(|| unsafe {
        let b = StaticReserve::new().claim(CLAIM_BYTES).expect("the runtime's block fits the reserve");
        assert_eq!(b.len, CLAIM_BYTES);
        assert_eq!(b.base.get() & 15, 0);
        assert_eq!(b.base.ptr::<u8>(), addr_of_mut!(DKRT_RESERVE) as *mut u8, "the block is the bss reserve");
        assert!(StaticReserve::new().claim(CLAIM_BYTES + 1).is_none());
        assert!(StaticReserve::new().claim(0).is_none(), "never a block of 0 bytes");
    });
}

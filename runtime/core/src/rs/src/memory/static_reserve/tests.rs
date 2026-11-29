use super::*;
use crate::fake_platform::address_map::AddressMap;

#[test]
fn each_block_has_its_own_span_whatever_the_order_of_the_claims() {
    let map = AddressMap::new();
    map.map_runtime_memory();
    map.with_addresses(|| unsafe {
        let mut reserve = StaticReserve::new();
        // the package first: the arena's span is still the arena's
        let package = reserve.claim(Block::Package, PACKAGE_SPAN - 32).expect("a package of less than the block");
        let arena = reserve.claim(Block::Arena, ARENA_SPAN).expect("the arena span fits the reserve");
        assert_eq!(arena.len, ARENA_SPAN);
        assert_eq!(arena.base.ptr::<u8>(), addr_of_mut!(DKRT_RESERVE) as *mut u8, "the arena's span starts the bss reserve");
        assert_eq!(package.len, PACKAGE_SPAN, "the package block is the whole second span, whatever the claim asked");
        assert_eq!(package.base.get(), arena.base.get() + ARENA_SPAN);
        assert_eq!((arena.base.get() & 15, package.base.get() & 15), (0, 0));
    });
}

#[test]
fn a_claim_over_its_span_or_for_nothing_is_refused_and_does_not_take_the_span() {
    let map = AddressMap::new();
    map.map_runtime_memory();
    map.with_addresses(|| unsafe {
        let mut reserve = StaticReserve::new();
        assert!(reserve.claim(Block::Arena, ARENA_SPAN + 1).is_none());
        assert!(reserve.claim(Block::Arena, 0).is_none(), "never a block of 0 bytes");
        assert!(reserve.claim(Block::Arena, ARENA_SPAN).is_some(), "the refused claims took nothing");
        assert!(reserve.claim(Block::Package, PACKAGE_SPAN + 16).is_none(), "a package over the reserve's block is refused");
        assert!(reserve.claim(Block::Package, PACKAGE_SPAN).is_some());
    });
}

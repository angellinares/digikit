//! The block clock seam: the runtime object asks for the anchor `cf.link.site.block_isr.counter_lit` (optional), and the Syntakt's port file resolves it,
//! so `dkrt_blocks` counts the MAIN audio ticks there as it counts the SHARC link's blocks on the other devices.

use super::repo;

const ANCHOR: &str = "cf.link.site.block_isr.counter_lit";

#[test]
fn the_syntakt_port_resolves_the_block_clock_anchor_the_runtime_reads() {
    let object = std::fs::read_to_string(repo().join("runtime/core/build/runtime.dko.json")).unwrap();
    assert!(object.contains(ANCHOR), "the runtime object no longer reads {ANCHOR}");
    let port: toml::Table = std::fs::read_to_string(repo().join("ports/st-1.42.toml")).unwrap().parse().unwrap();
    let anchor = port["anchor"].as_array().unwrap().iter().find(|a| a["name"].as_str() == Some(ANCHOR));
    let anchor = anchor.unwrap_or_else(|| panic!("ports/st-1.42.toml resolves no {ANCHOR}: run `mise run patch:port`"));
    let addr = anchor["addr"].as_integer().unwrap() as u32;
    let len = anchor["len"].as_integer().unwrap();
    assert!((0x4000_0000..0x4100_0000).contains(&addr) && len == 4, "a 4-byte literal in the firmware's code: {addr:#x} len {len}");
}

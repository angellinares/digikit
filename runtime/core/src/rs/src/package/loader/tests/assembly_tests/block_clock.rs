//! The block clock seam: the runtime object asks for the anchor `cf.link.site.block_isr.counter_lit` (optional), and the port file of every device with no SHARC link (`[capabilities] dsp = "peer"`) resolves it,
//! so `dkrt_blocks` counts the MAIN audio ticks there as it counts the SHARC link's blocks on the other devices.

use super::repo;

const ANCHOR: &str = "cf.link.site.block_isr.counter_lit";

#[test]
fn the_port_of_a_device_without_a_sharc_link_resolves_the_block_clock_anchor_the_runtime_reads() {
    let object =
        std::fs::read_to_string(repo().join("runtime/core/build/runtime.dko.json")).unwrap();
    assert!(
        object.contains(ANCHOR),
        "the runtime object no longer reads {ANCHOR}"
    );
    let table = |path: &std::path::Path| -> toml::Table {
        std::fs::read_to_string(path).unwrap().parse().unwrap()
    };
    let mut checked = 0;
    for file in std::fs::read_dir(repo().join("devices"))
        .unwrap()
        .map(|e| e.unwrap().path())
    {
        if file.extension().is_none_or(|e| e != "toml") {
            continue;
        }
        let device = table(&file);
        if device
            .get("capabilities")
            .and_then(|c| c.get("dsp"))
            .and_then(|d| d.as_str())
            != Some("peer")
        {
            continue;
        }
        let short = device["device"]["short"].as_str().unwrap().to_string();
        for port in std::fs::read_dir(repo().join("ports"))
            .unwrap()
            .map(|e| e.unwrap().path())
        {
            let name = port.file_name().unwrap().to_string_lossy().to_string();
            if !name.starts_with(&format!("{short}-")) || !name.ends_with(".toml") {
                continue;
            }
            let port_file = table(&port);
            let anchor = port_file["anchor"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["name"].as_str() == Some(ANCHOR));
            let anchor = anchor.unwrap_or_else(|| {
                panic!("{name} resolves no {ANCHOR}: run `mise run patch:port`")
            });
            let addr = anchor["addr"].as_integer().unwrap() as u32;
            let len = anchor["len"].as_integer().unwrap();
            assert!(
                (0x4000_0000..0x4100_0000).contains(&addr) && len == 4,
                "a 4-byte literal in the firmware's code: {name} {addr:#x} len {len}"
            );
            checked += 1;
        }
    }
    assert!(
        checked > 0,
        "no port of a device with no SHARC link was found"
    );
}

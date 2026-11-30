use super::{cores_in, tiers};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn config() -> Value {
    json!({
        "_contexts": { "workbench": { "SHARC_FAST_AUTO": "4,2,0" } },
        "aa": { "fast_regions": "r1", "blocktrans": "b1", "fallback_regions": "f1" },
        "bb": { "fast_regions": "r2", "fallback_regions": "f2" },
    })
}

fn slots() -> Vec<(String, &'static str)> {
    vec![("aa".into(), ""), ("bb".into(), "_2")]
}

fn run(env: &[(&str, &str)]) -> BTreeMap<String, String> {
    let env: BTreeMap<_, _> = env
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    tiers(&config(), &slots(), &|name| env.get(name).cloned())
        .into_iter()
        .collect()
}

#[test]
fn lists_follow_the_slot_suffix_and_the_context_default_is_added() {
    let got = run(&[]);
    assert_eq!(got["SHARC_FAST_REGIONS"], "r1");
    assert_eq!(got["SHARC_BLOCKTRANS"], "b1");
    assert_eq!(got["SHARC_FAST_FALLBACK_REGIONS"], "f1");
    assert_eq!(got["SHARC_FAST_REGIONS_2"], "r2");
    assert_eq!(got["SHARC_FAST_FALLBACK_REGIONS_2"], "f2");
    assert!(!got.contains_key("SHARC_BLOCKTRANS_2"));
    assert_eq!(got["SHARC_FAST_AUTO"], "4,2,0");
}

#[test]
fn an_explicit_value_is_never_replaced_even_when_empty() {
    let got = run(&[("SHARC_FAST_REGIONS", ""), ("SHARC_FAST_AUTO", "")]);
    assert!(!got.contains_key("SHARC_FAST_REGIONS"));
    assert!(!got.contains_key("SHARC_FAST_AUTO"));
    assert_eq!(got["SHARC_BLOCKTRANS"], "b1");
}

#[test]
fn fast_off_adds_no_lists_but_keeps_the_context_default() {
    let got = run(&[("DIGI_EMU_FAST", "0")]);
    assert_eq!(got.keys().collect::<Vec<_>>(), ["SHARC_FAST_AUTO"]);
}

#[test]
fn explicit_regions_or_auto_suppress_that_slots_fallback() {
    let got = run(&[("SHARC_FAST_REGIONS_2", "x")]);
    assert!(!got.contains_key("SHARC_FAST_FALLBACK_REGIONS_2"));
    assert!(got.contains_key("SHARC_FAST_FALLBACK_REGIONS"));
    let got = run(&[("SHARC_FAST_AUTO", "1")]);
    assert!(!got.contains_key("SHARC_FAST_FALLBACK_REGIONS"));
    assert!(!got.contains_key("SHARC_FAST_FALLBACK_REGIONS_2"));
    assert_eq!(got["SHARC_FAST_REGIONS"], "r1");
}

#[test]
fn a_conditional_context_and_unknown_firmware_add_nothing() {
    let mut config = config();
    config["_contexts"]["workbench"]["when"] = json!("generic-core");
    let got = tiers(&config, &[("zz".into(), "")], &|_| None);
    assert!(got.is_empty());
}

#[test]
fn cores_json_is_read_when_present_and_ignored_otherwise() {
    let got =
        cores_in(r#"{"DIGI_SHARC_CORE_LIB_DN2":"/a.dylib","DIGI_SHARC_CORE_LIB_DT2":"/b.dylib"}"#);
    assert_eq!(
        got,
        [
            (
                "DIGI_SHARC_CORE_LIB_DN2".to_string(),
                "/a.dylib".to_string()
            ),
            (
                "DIGI_SHARC_CORE_LIB_DT2".to_string(),
                "/b.dylib".to_string()
            ),
        ]
    );
    assert!(cores_in("").is_empty(), "absent file");
    assert!(cores_in("not json").is_empty());
    assert!(cores_in("[1,2]").is_empty());
}

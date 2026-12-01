use super::*;

const TOML: &str = r#"
[module]
id = "you/demo"
version = "0.2.0"
name = "Demo"
category = "test"
type = "raw"
author = "you"
status = "experimental"
summary = "s"
ports = ["dn2-1.12"]
requires = ["core/usb-bulk"]

[[service_import]]
service = "svc-demo"
min_version = "1.2.0"
names = ["demo_call"]

[[object]]
path = "build/x.dko.json"
sources = ["src/x.c"]
place = "cf.expansion"
"#;

#[test]
fn a_manifest_gives_identity_devices_and_needs_without_objects() {
    let s = ManifestSummary::of_text(TOML).unwrap();
    assert_eq!((s.id.as_str(), s.version.as_str()), ("you/demo", "0.2.0"));
    assert_eq!(s.ports, ["dn2-1.12"]);
    assert_eq!(
        s.needs,
        [NeedSummary {
            service: "svc-demo".into(),
            min_version: "1.2.0".into()
        }]
    );
    assert_eq!(s.requires, ["core/usb-bulk"]);
    assert!(s.runtime);
    let json = serde_json::to_value(&s).unwrap();
    assert_eq!(json["type"], "raw");
}

#[test]
fn a_text_without_a_module_table_is_refused() {
    assert!(ManifestSummary::of_text("[targets]\n").is_err());
}

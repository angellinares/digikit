//! Read and render the summary from a portable comparison manifest.

use std::{fmt::Write, fs::File, io::Read, path::Path};

use serde_json::Value;

use super::{escape, field, items, portable};

const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;

pub(super) fn evidence(out: &Path, comparison: &Value) -> Option<Value> {
    let name = field(comparison, "file");
    if !portable(name, "comparison", ".json") {
        return None;
    }
    let file = out.canonicalize().ok()?.join(name);
    if file.canonicalize().ok()? != file || !file.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(file)
        .ok()?
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return None;
    }
    let data: Value = serde_json::from_slice(&bytes).ok()?;
    (data["schema"] == "dk.audio-compare/1").then_some(data)
}

pub(super) fn summary(out: &mut String, evidence: &Value) {
    if evidence["delta"].is_object() {
        let rms = metric(&evidence["delta"]["rmsDbfs"], "dB");
        let peak = metric(&evidence["delta"]["peakDbfs"], "dB");
        writeln!(
            out,
            r#"<p class="levels">Candidate − baseline · Δ RMS {rms} · Δ peak {peak}</p>"#
        )
        .unwrap();
    }
    let match_text = match field(evidence, "inputMatch") {
        "same" => "Same recorded input",
        "different" => "Recorded inputs differ",
        _ => "",
    };
    let pcm_reason = field(&evidence["pcm"], "reason");
    for message in [match_text, pcm_reason]
        .into_iter()
        .chain(items(evidence, "warnings").iter().filter_map(Value::as_str))
        .filter(|message| !message.is_empty())
    {
        writeln!(out, r#"<p class="muted">{}</p>"#, escape(message)).unwrap();
    }
}

pub(super) fn levels(out: &mut String, take: &Value) {
    let identity = ["device", "tap"]
        .map(|key| field(take, key))
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join(" · ");
    if !identity.is_empty() {
        writeln!(out, r#"<p class="muted">{}</p>"#, escape(&identity)).unwrap();
    }
    let summary = &take["summary"];
    if summary.is_object() {
        let peak = metric(&summary["fingerprint"]["peak_db"], "dBFS");
        let rms = metric(&summary["rmsDbfs"], "dBFS");
        writeln!(out, r#"<p class="levels">Peak {peak}<br>RMS {rms}</p>"#).unwrap();
    }
}

fn metric(value: &Value, unit: &str) -> String {
    value
        .as_f64()
        .map_or_else(|| "—".into(), |number| format!("{number:.2} {unit}"))
}

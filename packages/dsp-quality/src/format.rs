//! Offline HTML and Markdown views of the native DSP quality report.

use serde_json::{Value, to_string_pretty};
use std::{fmt::Write, path::Path};

mod comparison;

const THEME: &str = include_str!("../../workbench-core/ui/styles/themes/digikit.css");
const PALETTE: &str = include_str!("../../workbench-core/ui/styles/palettes/lavender.css");
const STYLE: &str = include_str!("../../sharc-rig-kit/src/quality-html.css");
const PLAYER: &str = include_str!("../../sharc-rig-kit/src/quality-listen.js");
const TAKES: [(&str, &str); 2] = [("baseline", "A · Baseline"), ("candidate", "B · Candidate")];

fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}

fn items<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value[name].as_array().map_or(&[], Vec::as_slice)
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn markdown_text(text: &str) -> String {
    let mut escaped = String::new();
    for ch in escape(text).chars() {
        match ch {
            '\r' | '\n' => escaped.push(' '),
            '\\' | '`' | '*' | '_' | '[' | ']' | '#' | '|' | '-' | '+' | '!' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn code(value: &Value) -> String {
    format!("<code>{}</code>", escape(&value.to_string()))
}

fn portable(path: &str, kind: &str, extension: &str) -> bool {
    path.strip_prefix("quality-media/")
        .and_then(|name| name.strip_prefix(kind))
        .and_then(|name| name.strip_prefix('-'))
        .and_then(|name| name.strip_suffix(extension))
        .is_some_and(|digest| {
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
}

fn plot_label(path: &str) -> Option<&'static str> {
    [
        ("left", "Left channel"),
        ("right", "Right channel"),
        ("waveform", "Mono channel"),
        ("plot", "Comparison plot"),
    ]
    .into_iter()
    .find_map(|(kind, label)| portable(path, kind, ".png").then_some(label))
}

fn verdict(check: &Value) -> &'static str {
    if check["ok"] == true { "pass" } else { "fail" }
}

fn badge(text: &str, status: &str) -> String {
    let class = match status {
        "pass" => "pass",
        "skip" => "skipped",
        _ => "fail",
    };
    format!(r#"<span class="status {class}">{}</span>"#, escape(text))
}

fn html_diagnostics(output: &mut String, title: &str, messages: &[Value]) {
    if messages.is_empty() {
        return;
    }
    write!(output, r#"<div class="callout"><h3>{title}</h3><ul>"#).unwrap();
    for message in messages.iter().filter_map(Value::as_str) {
        writeln!(output, "<li>{}</li>", escape(message)).unwrap();
    }
    output.push_str("</ul></div>\n");
}

pub(crate) fn markdown(report: &Value) -> String {
    let mut output = format!(
        "# DSP quality · {}\n\n**{}** · {} · {} Hz\n",
        markdown_text(field(report, "module")),
        markdown_text(&field(report, "outcome").to_uppercase()),
        markdown_text(field(report, "scope")),
        report["sampleRate"].as_u64().unwrap_or_default(),
    );
    for message in items(report, "diagnostics")
        .iter()
        .filter_map(Value::as_str)
    {
        writeln!(output, "\n- {}", markdown_text(message)).unwrap();
    }
    if report["provenance"]
        .as_object()
        .is_some_and(|object| !object.is_empty())
    {
        writeln!(output, "\nBuild tools {}", code(&report["provenance"])).unwrap();
    }
    output.push_str("\n## Baseline conformance\n");
    let baseline = &report["baseline"];
    if let Some(status) = baseline["status"].as_str() {
        writeln!(
            output,
            "\n**{}** · {}",
            markdown_text(&status.to_uppercase()),
            markdown_text(field(baseline, "file"))
        )
        .unwrap();
        if let Some(message) = baseline["message"].as_str() {
            writeln!(output, "\n{}", markdown_text(message)).unwrap();
        }
        if let Some(sha) = baseline["sha256"].as_str() {
            writeln!(output, "\nBaseline TOML SHA-256 {}", markdown_text(sha)).unwrap();
        }
        for case in items(baseline, "cases") {
            markdown_case(&mut output, case);
        }
    } else {
        output.push_str("\nBaseline conformance was not run in this report.\n");
    }
    output.push_str("\n## Module-specific checks\n");
    for file in items(report, "files") {
        writeln!(output, "\n{}", markdown_text(field(file, "file"))).unwrap();
        if let Some(sha) = file["sha256"].as_str() {
            writeln!(output, "\nCase file SHA-256 <code>{}</code>", escape(sha)).unwrap();
        }
        if let Some(message) = file["message"].as_str() {
            writeln!(output, "\n**FAIL** · {}", markdown_text(message)).unwrap();
        }
        for case in items(file, "cases") {
            markdown_case(&mut output, case);
        }
    }
    let comparisons = items(report, "comparisons");
    if !comparisons.is_empty() {
        output.push_str("\n## Listening comparisons\n\nListening verdict pending human review.\n");
        for (index, comparison) in comparisons.iter().enumerate() {
            write!(output, "\n- Comparison {}", index + 1).unwrap();
            let file = field(comparison, "file");
            if portable(file, "comparison", ".json") {
                write!(output, " · [Comparison JSON]({file})").unwrap();
            }
            for (side, label) in TAKES {
                let take = &comparison[side];
                let source = markdown_text(field(take, "file"));
                write!(output, "\n  - {label} · {source}").unwrap();
                let wav = field(take, "wav");
                if portable(wav, "audio", ".wav") {
                    write!(output, " · [WAV]({wav})").unwrap();
                }
            }
            for plot in items(comparison, "plots").iter().filter_map(Value::as_str) {
                if let Some(label) = plot_label(plot) {
                    write!(output, "\n  - [{label}]({plot})").unwrap();
                }
            }
            output.push('\n');
        }
    }
    let diagnostics = items(report, "mediaDiagnostics");
    if !diagnostics.is_empty() {
        output.push_str("\n## Media diagnostics\n");
        for message in diagnostics.iter().filter_map(Value::as_str) {
            writeln!(output, "\n- {}", markdown_text(message)).unwrap();
        }
    }
    output
}

fn markdown_case(output: &mut String, case: &Value) {
    writeln!(
        output,
        "\n### {} · {} · {} · {}\n",
        markdown_text(field(case, "case")),
        markdown_text(case["device"].as_str().unwrap_or("no device")),
        markdown_text(field(case, "tap")),
        markdown_text(&field(case, "status").to_uppercase()),
    )
    .unwrap();
    if let Some(message) = case["message"].as_str() {
        writeln!(output, "{}\n", markdown_text(message)).unwrap();
    }
    for (name, key) in [
        ("Settings", "settings"),
        ("Linked DSP SHA-256", "linkedSha256"),
        ("Counts", "counts"),
        ("Seeded fill counts", "seededFillCounts"),
    ] {
        if let Some(value) = case.get(key) {
            writeln!(output, "{name} {}\n", code(value)).unwrap();
        }
    }
    for check in items(case, "checks") {
        write!(
            output,
            "- **{}** · {}",
            verdict(check).to_uppercase(),
            markdown_text(field(check, "kind"))
        )
        .unwrap();
        if let Some(message) = check["message"]
            .as_str()
            .filter(|message| !message.is_empty())
        {
            write!(output, " · {}", markdown_text(message)).unwrap();
        }
        writeln!(
            output,
            "\n  Observed {}. Expected {}.",
            code(&check["observed"]),
            code(&check["expected"])
        )
        .unwrap();
        if let Some(reference) = check.get("reference") {
            writeln!(output, "  Reference {}.", code(reference)).unwrap();
        }
    }
}

pub(crate) fn html(report: &Value, out: &Path) -> String {
    let title = escape(field(report, "module"));
    let outcome = field(report, "outcome");
    let scope = escape(field(report, "scope"));
    let overall = badge(&format!("Rig checks {outcome}"), outcome);
    let files = items(report, "files");
    let baseline = &report["baseline"];
    let baseline_cases = items(baseline, "cases");
    let cases = || {
        baseline_cases
            .iter()
            .chain(files.iter().flat_map(|file| items(file, "cases")))
    };
    let checks = || cases().flat_map(|case| items(case, "checks"));
    let comparisons = items(report, "comparisons");
    let media_diagnostics = items(report, "mediaDiagnostics");
    let listening = !comparisons.is_empty() || !media_diagnostics.is_empty();
    let mut output = format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; media-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{title} · DSP quality</title>
<style>
{THEME}
{PALETTE}
{STYLE}
</style>
</head>
<body>
<header><div class="wrap"><strong>digikit</strong><nav aria-label="Report sections">"#
    );
    if listening {
        output.push_str(r##"<a href="#listening">Listening</a>"##);
    }
    write!(output, r##"<a href="#baseline">Baseline</a><a href="#rig-cases">Module checks</a></nav></div></header>
<main class="wrap">
<section class="hero" aria-labelledby="title">
<div class="heading"><div><p class="muted">DSP quality</p><h1 id="title">{title}</h1></div>{overall}</div>
<p class="scope">Scope covers {scope}. Listening review is recorded separately.</p>
<dl class="overview">"##).unwrap();
    for (name, value) in [
        (
            "Cases passed",
            format!(
                "{} / {}",
                cases().filter(|case| case["status"] == "pass").count(),
                cases().count()
            ),
        ),
        (
            "Checks passed",
            format!(
                "{} / {}",
                checks().filter(|check| verdict(check) == "pass").count(),
                checks().count()
            ),
        ),
        (
            "Rig sample rate",
            format!(
                "{} kHz",
                report["sampleRate"].as_f64().unwrap_or_default() / 1000.0
            ),
        ),
    ] {
        writeln!(
            output,
            r#"<div class="field"><dt>{name}</dt><dd>{value}</dd></div>"#
        )
        .unwrap();
    }
    output.push_str("</dl>\n");
    html_diagnostics(
        &mut output,
        "Rig and report diagnostics",
        items(report, "diagnostics"),
    );
    output.push_str("</section>\n");
    if listening {
        output.push_str(r#"<section id="listening" aria-labelledby="listening-title"><div class="heading"><h2 id="listening-title">A/B listening</h2>"#);
        if !comparisons.is_empty() {
            output.push_str(r#"<p class="muted">Listening review pending</p>"#);
        }
        output.push_str("</div>\n");
        html_diagnostics(&mut output, "Media diagnostics", media_diagnostics);
        for (index, comparison) in comparisons.iter().enumerate() {
            html_comparison(&mut output, comparison, index + 1, out);
        }
        output.push_str("</section>\n");
    }
    output.push_str(r#"<section id="baseline" aria-labelledby="baseline-title"><h2 id="baseline-title">Baseline conformance</h2>"#);
    if let Some(status) = baseline["status"].as_str() {
        writeln!(
            output,
            "<p>{} {}</p>",
            badge(&status.to_uppercase(), status),
            escape(field(baseline, "file"))
        )
        .unwrap();
        if let Some(message) = baseline["message"].as_str() {
            writeln!(output, "<p>{}</p>", escape(message)).unwrap();
        }
        if let Some(sha) = baseline["sha256"].as_str() {
            writeln!(
                output,
                r#"<p class="muted">Baseline TOML SHA-256 <code>{}</code></p>"#,
                escape(sha)
            )
            .unwrap();
        }
        for case in baseline_cases {
            html_case(&mut output, case);
        }
    } else {
        output.push_str("<p>Baseline conformance was not run in this report.</p>");
    }
    output.push_str(r#"</section><section id="rig-cases" aria-labelledby="rig-cases-title"><h2 id="rig-cases-title">Module-specific checks</h2>"#);
    if files.is_empty() {
        output.push_str(r#"<p class="muted">No rig cases reported.</p>"#);
    }
    for file in files {
        writeln!(
            output,
            r#"<article class="file"><h3>{}</h3>"#,
            escape(field(file, "file"))
        )
        .unwrap();
        if let Some(sha) = file["sha256"].as_str() {
            writeln!(
                output,
                r#"<p class="muted">Case file SHA-256 <code>{}</code></p>"#,
                escape(sha)
            )
            .unwrap();
        }
        if let Some(message) = file["message"].as_str() {
            writeln!(
                output,
                "<p>{} {}</p>",
                badge("Fail", "fail"),
                escape(message)
            )
            .unwrap();
        }
        for case in items(file, "cases") {
            html_case(&mut output, case);
        }
        output.push_str("</article>\n");
    }
    output.push_str("</section>\n<footer>");
    if let Some(provenance) = report["provenance"]
        .as_object()
        .filter(|object| !object.is_empty())
    {
        writeln!(
            output,
            "<details><summary>Build tool provenance</summary><pre>{}</pre></details>",
            escape(&to_string_pretty(provenance).unwrap())
        )
        .unwrap();
    } else {
        output.push_str(&escape(field(report, "schema")));
    }
    writeln!(
        output,
        "</footer>\n</main>\n<script>\n{PLAYER}\n</script>\n</body>\n</html>"
    )
    .unwrap();
    output
}

fn html_case(output: &mut String, case: &Value) {
    let status = field(case, "status");
    let open = if matches!(status, "pass" | "skip") {
        ""
    } else {
        " open"
    };
    let checks = items(case, "checks");
    writeln!(output, r#"<details class="case"{open}><summary>{} <strong>{}</strong><span class="muted"> · {} · {} · {} checks</span></summary><div class="case-body">"#,
        badge(status, status), escape(field(case, "case")), escape(case["device"].as_str().unwrap_or("No device")), escape(field(case, "tap")), checks.len()).unwrap();
    if let Some(message) = case["message"].as_str() {
        writeln!(output, "<p>{}</p>", escape(message)).unwrap();
    }
    if !checks.is_empty() {
        output.push_str(r#"<div class="checks">"#);
        for check in checks {
            let status = verdict(check);
            writeln!(
                output,
                r#"<article class="check"><h4>{} {}</h4>"#,
                badge(if status == "pass" { "Pass" } else { "Fail" }, status),
                escape(field(check, "kind"))
            )
            .unwrap();
            if let Some(message) = check["message"]
                .as_str()
                .filter(|message| !message.is_empty())
            {
                writeln!(output, "<p>{}</p>", escape(message)).unwrap();
            }
            writeln!(
                output,
                "<dl><dt>Observed</dt><dd>{}</dd><dt>Expected</dt><dd>{}</dd>",
                code(&check["observed"]),
                code(&check["expected"])
            )
            .unwrap();
            if let Some(reference) = check.get("reference") {
                writeln!(output, "<dt>Reference</dt><dd>{}</dd>", code(reference)).unwrap();
            }
            output.push_str("</dl></article>\n");
        }
        output.push_str("</div>\n");
    }
    let details: serde_json::Map<String, Value> =
        ["settings", "counts", "seededFillCounts", "linkedSha256"]
            .into_iter()
            .filter_map(|name| case.get(name).map(|value| (name.to_owned(), value.clone())))
            .collect();
    if !details.is_empty() {
        writeln!(
            output,
            "<details><summary>Settings, counts and build</summary><pre>{}</pre></details>",
            escape(&to_string_pretty(&details).unwrap())
        )
        .unwrap();
    }
    output.push_str("</div></details>\n");
}

fn html_comparison(output: &mut String, comparison: &Value, index: usize, out: &Path) {
    let evidence = comparison::evidence(out, comparison).unwrap_or(Value::Null);
    writeln!(
        output,
        r#"<article class="card comparison"><h3>Comparison {index}</h3>"#
    )
    .unwrap();
    comparison::summary(output, &evidence);
    output.push_str(r#"<div class="grid">"#);
    let mut audio = Vec::new();
    for (side, label) in TAKES {
        let take = &comparison[side];
        let wav = field(take, "wav");
        let source = escape(field(take, "file"));
        writeln!(
            output,
            r#"<div class="take"><h4>{label}</h4><p class="muted">{source}</p>"#
        )
        .unwrap();
        comparison::levels(output, &evidence[side]);
        output.push_str(r#"<div class="evidence">"#);
        if portable(wav, "audio", ".wav") {
            audio.push((label, wav));
            writeln!(output, r#"<a href="./{wav}">WAV</a>"#).unwrap();
        } else {
            output.push_str(r#"<span class="muted">WAV unavailable</span>"#);
        }
        output.push_str("</div></div>\n");
    }
    output.push_str("</div>\n");
    if !audio.is_empty() {
        output.push_str(r#"<div data-comparison-player><div class="player"><div class="takes" role="group" aria-label="Playback version" hidden>"#);
        for (index, (label, _)) in audio.iter().enumerate() {
            writeln!(
                output,
                r#"<button type="button" aria-pressed="{}">{label}</button>"#,
                index == 0
            )
            .unwrap();
        }
        output.push_str("</div>\n");
        for (index, (label, path)) in audio.iter().enumerate() {
            let hidden = if index == 0 { "" } else { " hidden" };
            writeln!(output, r#"<audio controls preload="metadata" aria-label="{label}" src="./{}"{hidden}></audio>"#, escape(path)).unwrap();
        }
        output.push_str(r#"</div><p class="status-text" role="status"></p></div>"#);
    }
    output.push_str(r#"<div class="grid">"#);
    for plot in items(comparison, "plots").iter().filter_map(Value::as_str) {
        if let Some(label) = plot_label(plot) {
            let plot = escape(plot);
            writeln!(output, r#"<figure class="plot"><figcaption>{label}</figcaption><a href="./{plot}"><img loading="lazy" src="./{plot}" alt="{label} comparison plot at full size"></a></figure>"#).unwrap();
        }
    }
    output.push_str(r#"</div><div class="evidence">"#);
    let file = field(comparison, "file");
    if portable(file, "comparison", ".json") {
        writeln!(output, r#"<a href="./{file}">Comparison JSON</a>"#).unwrap();
    }
    output.push_str("</div></article>\n");
}

#[cfg(test)]
mod tests;

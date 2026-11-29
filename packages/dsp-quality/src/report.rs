use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    QualityModule, baseline,
    cases::Cases,
    format,
    output::publish,
    placement::FxBuild,
    preview::render_comparison,
    progress::{Observer, Progress, ProgressSink, Stage},
    source::read,
};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Format {
    Json,
    Markdown,
    Html,
}

impl Format {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim() {
            "json" => Ok(Self::Json),
            "markdown" => Ok(Self::Markdown),
            "html" => Ok(Self::Html),
            _ => Err("--emit requires a comma-separated list of json, markdown or html".into()),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Markdown => "markdown",
            Self::Html => "html",
        }
    }

    fn filename(self) -> &'static str {
        match self {
            Self::Json => "quality.json",
            Self::Markdown => "quality.md",
            Self::Html => "quality.html",
        }
    }
}

pub struct QualityRun {
    passed: bool,
    files: BTreeMap<Format, PathBuf>,
}

impl QualityRun {
    pub fn passed(&self) -> bool {
        self.passed
    }
    pub fn files(&self) -> &BTreeMap<Format, PathBuf> {
        &self.files
    }
}

/// Run shared baseline conformance and the module’s authored checks.
pub fn run_checks(module: &QualityModule) -> Value {
    run_checks_with_progress(module, &mut Observer::new(None))
}

fn empty_report(id: &str) -> Value {
    json!({
        "schema": "dk.module-quality/1",
        "module": id,
        "scope": "SHARC rig checks",
        "sampleRate": crate::listening::RATE,
        "outcome": "fail",
        "provenance": {"runner": "native"},
        "baseline": {"status": "error", "cases": []},
        "files": [], "comparisons": [], "diagnostics": [],
    })
}

fn run_checks_with_progress(module: &QualityModule, progress: &mut Observer<'_>) -> Value {
    let mut report = empty_report(module.id());
    let result = if module.is_machine() {
        crate::machine::report::run(module, &mut report, progress)
    } else {
        run_fx(module, &mut report, progress)
    };
    match result {
        Ok(files) => {
            if report["baseline"]["status"] == "pass"
                && files.iter().all(|file| {
                    file.get("message").is_none()
                        && file["cases"].as_array().is_some_and(|cases| {
                            !cases.is_empty() && cases.iter().all(|case| case["status"] == "pass")
                        })
                })
            {
                report["outcome"] = json!("pass");
            }
            report["files"] = json!(files);
        }
        Err(message) => {
            if report["baseline"]["status"] == "error"
                && report["baseline"].get("message").is_none()
            {
                report["baseline"]["message"] =
                    json!("The rig could not start. See report diagnostics.");
            }
            report["diagnostics"] = json!([message]);
        }
    }
    report
}

fn run_fx(
    module: &QualityModule,
    report: &mut Value,
    progress: &mut Observer<'_>,
) -> Result<Vec<Value>, String> {
    module.check_core().and_then(|(device, core)| {
        report["provenance"]["rigDevice"] = json!(device);
        report["provenance"]["coreImage"] = json!(core.image);
        let built = FxBuild::load(module.root(), device, &module.sources(device)?)?;
        let files = RigFile::load_all(module, Cases::parse);
        if let Ok(files) = &files {
            progress.emit(|| Progress::CaseList {
                section: Stage::ModuleChecks,
                cases: files
                    .iter()
                    .flat_map(|file| {
                        file.cases
                            .iter()
                            .flat_map(|cases| cases.plans(&file.path, device))
                    })
                    .collect(),
            });
        }
        progress.stage(Stage::Baseline);
        report["baseline"] = baseline::run(&built, core, module, device, progress)
            .unwrap_or_else(|message| json!({"status": "error", "cases": [], "message": message}));
        progress.stage(Stage::ModuleChecks);
        Ok(files?
            .into_iter()
            .map(|file| {
                let cases = file
                    .cases
                    .as_ref()
                    .map(|cases| {
                        cases.run(
                            &file.path,
                            &file.fixture_dir,
                            &built,
                            core,
                            module,
                            progress,
                        )
                    })
                    .map_err(Clone::clone);
                file.report(cases)
            })
            .collect::<Vec<_>>())
    })
}

pub(crate) struct RigFile<T> {
    pub(crate) path: String,
    pub(crate) fixture_dir: PathBuf,
    sha256: Option<String>,
    pub(crate) cases: Result<T, String>,
}

impl<T> RigFile<T> {
    pub(crate) fn load_all(
        module: &QualityModule,
        parse: impl Fn(&str) -> Result<T, String>,
    ) -> Result<Vec<Self>, String> {
        let paths = module.case_files()?;
        if paths.is_empty() {
            return Err("No declarative TOML rig cases found.".into());
        }
        Ok(paths
            .iter()
            .map(|path| {
                let mut sha256 = None;
                let cases = read(path).and_then(|contents| {
                    sha256 = Some(format!("{:x}", Sha256::digest(contents.as_bytes())));
                    parse(&contents)
                });
                Self {
                    fixture_dir: path
                        .parent()
                        .expect("rig case file has a parent")
                        .to_owned(),
                    path: path
                        .strip_prefix(module.root())
                        .unwrap_or(path)
                        .to_string_lossy()
                        .into_owned(),
                    sha256,
                    cases,
                }
            })
            .collect())
    }

    pub(crate) fn report(&self, cases: Result<Vec<Value>, String>) -> Value {
        let mut file = json!({"file": self.path, "cases": []});
        if let Some(sha256) = &self.sha256 {
            file["sha256"] = json!(sha256);
        }
        match cases {
            Ok(cases) if !cases.is_empty() => file["cases"] = json!(cases),
            Ok(_) => file["message"] = json!("The file declares no rig cases."),
            Err(message) => file["message"] = json!(message),
        }
        file
    }
}

/// Portable audio comparisons prepared by a report caller.
#[derive(Default, serde::Deserialize)]
pub struct Attachments {
    comparisons: Vec<Value>,
    diagnostics: Vec<String>,
}

/// Run checks and the listening render, sending live progress when requested.
pub fn write_report<'a>(
    root: &Path,
    id: &str,
    out: &Path,
    formats: &[Format],
    attachments: Attachments,
    progress: Option<&'a mut ProgressSink<'a>>,
) -> Result<QualityRun, String> {
    let mut progress = Observer::new(progress);
    progress.stage(Stage::Preparing);
    fs::create_dir_all(out).map_err(|e| format!("{}: {e}", out.display()))?;
    let source = QualityModule::find(root, id)
        .and_then(|source| source.ok_or_else(|| format!("{id} has no authored DSP rig suite.")));
    let mut report = match source {
        Ok(module) => {
            let mut report = run_checks_with_progress(&module, &mut progress);
            progress.stage(Stage::Listening);
            match render_comparison(&module, &mut progress)
                .and_then(|comparison| comparison.write(out))
            {
                Ok(comparison) => report["comparisons"] = json!([comparison]),
                Err(message) => report["mediaDiagnostics"] = json!([message]),
            }
            report
        }
        Err(message) => {
            let mut report = empty_report(id);
            report["diagnostics"] = json!([message]);
            report
        }
    };
    progress.stage(Stage::Writing);
    if !attachments.comparisons.is_empty() {
        report["comparisons"]
            .as_array_mut()
            .expect("report comparisons are an array")
            .extend(attachments.comparisons);
    }
    if !attachments.diagnostics.is_empty() {
        let diagnostics = report
            .as_object_mut()
            .expect("report is an object")
            .entry("mediaDiagnostics")
            .or_insert_with(|| json!([]));
        diagnostics
            .as_array_mut()
            .expect("media diagnostics are an array")
            .extend(attachments.diagnostics.into_iter().map(Value::String));
    }
    Ok(QualityRun {
        passed: report["outcome"] == "pass",
        files: write_formats(&report, out, formats)?,
    })
}

fn write_formats(
    report: &Value,
    out: &Path,
    formats: &[Format],
) -> Result<BTreeMap<Format, PathBuf>, String> {
    let mut files = BTreeMap::new();
    // History discovers runs by quality.json, so publish that file after the other exports.
    let formats = formats
        .iter()
        .filter(|&&format| format != Format::Json)
        .copied()
        .chain(formats.contains(&Format::Json).then_some(Format::Json));
    for format in formats {
        let text = match format {
            Format::Json => serde_json::to_string_pretty(report).map_err(|e| e.to_string())? + "\n",
            Format::Markdown => format::markdown(report),
            Format::Html => format::html(report, out),
        };
        let path = out.join(format.filename());
        let result = match format {
            Format::Json => publish(&path, text.as_bytes()),
            _ => fs::write(&path, text),
        };
        result.map_err(|e| format!("{}: {e}", path.display()))?;
        files.insert(format, path);
    }
    Ok(files)
}

#[cfg(test)]
mod tests;

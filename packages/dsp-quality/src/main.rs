use std::{
    collections::HashMap,
    env,
    fmt::Display,
    io::{IsTerminal, Read, Write},
    path::PathBuf,
    process::ExitCode,
};

use dsp_quality::{Attachments, Format, Progress, ProgressSink, Stage, write_report};
use serde_json::json;

fn run() -> Result<bool, String> {
    let mut args = env::args().skip(1);
    let module = args.next().ok_or(
        "usage: dsp-quality MODULE --out DIR [--emit json,markdown,html] [--format json|text] [--progress]",
    )?;
    let mut out = None;
    let mut emit = vec![Format::Json, Format::Markdown];
    let mut as_json = false;
    let mut progress = false;
    let mut read_attachments = false;
    while let Some(flag) = args.next() {
        if flag == "--progress" {
            progress = true;
            continue;
        }
        if flag == "--attachments-stdin" {
            read_attachments = true;
            continue;
        }
        let value = args.next().ok_or_else(|| format!("{flag} needs a value"))?;
        match flag.as_str() {
            "--out" => out = Some(PathBuf::from(value)),
            "--emit" => {
                emit = value
                    .split(',')
                    .map(Format::parse)
                    .collect::<Result<_, _>>()?
            }
            "--format" if matches!(value.as_str(), "text" | "json") => as_json = value == "json",
            _ => return Err(format!("Invalid option {flag} {value}")),
        }
    }
    let out = out.ok_or("--out needs a report directory")?;
    let root = env::current_dir().map_err(|e| e.to_string())?;
    let attachments = if read_attachments {
        let mut bytes = Vec::new();
        std::io::stdin()
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("Read comparison attachments: {e}"))?;
        if bytes.len() > 1024 * 1024 {
            return Err("Comparison attachments exceed 1 MiB.".into());
        }
        serde_json::from_slice(&bytes)
            .map_err(|e| format!("Invalid comparison attachments: {e}"))?
    } else {
        Attachments::default()
    };
    let mut console = ConsoleProgress::new();
    let mut observe = |event| console.observe(event);
    let observer: Option<&mut ProgressSink<'_>> = if progress { Some(&mut observe) } else { None };
    let run = write_report(&root, &module, &out, &emit, attachments, observer)?;
    let outcome = if run.passed() { "pass" } else { "fail" };
    if as_json {
        let files = run
            .files()
            .iter()
            .map(|(format, path)| (format.name().into(), json!(path)))
            .collect::<serde_json::Map<_, _>>();
        println!(
            "{}",
            json!({ "files": files, "module": module, "outcome": outcome })
        );
    } else {
        println!(
            "{module} · declarative SHARC rig checks · {}",
            outcome.to_uppercase()
        );
        for path in run.files().values() {
            println!("{}", path.display());
        }
    }
    Ok(run.passed())
}

struct ConsoleProgress {
    names: HashMap<String, String>,
    interactive: bool,
    inline: bool,
    available: bool,
}

impl ConsoleProgress {
    fn new() -> Self {
        Self {
            names: HashMap::new(),
            interactive: std::io::stderr().is_terminal(),
            inline: false,
            available: true,
        }
    }

    fn line(&mut self, message: impl Display) {
        let prefix = if self.inline { "\n" } else { "" };
        self.inline = false;
        self.available = writeln!(std::io::stderr().lock(), "{prefix}{message}").is_ok();
    }

    fn observe(&mut self, event: Progress) {
        if !self.available {
            return;
        }
        match event {
            Progress::Stage { stage } => self.line(match stage {
                Stage::Preparing => "Preparing SHARC rig…",
                Stage::Baseline => "Baseline conformance",
                Stage::ModuleChecks => "Module-specific checks",
                Stage::Listening => "Rendering listening comparisons…",
                Stage::Writing => "Writing DSP report…",
            }),
            Progress::CaseList { cases, .. } => {
                self.names
                    .extend(cases.into_iter().map(|case| (case.id, case.name)));
            }
            Progress::CaseStarted { id } => {
                let name = self.names.get(&id).unwrap_or(&id);
                self.line(format!("  Running {name}"));
            }
            Progress::BlockProgress {
                id,
                completed,
                total,
            } if self.interactive => {
                let name = self.names.get(&id).unwrap_or(&id);
                let mut stderr = std::io::stderr().lock();
                self.available = write!(stderr, "\r  {name} · {completed}/{total} blocks")
                    .and_then(|()| stderr.flush())
                    .is_ok();
                self.inline = self.available;
            }
            Progress::CaseFinished { id, result } => {
                let name = self.names.get(&id).unwrap_or(&id);
                let outcome = result["status"].as_str().unwrap_or("error").to_uppercase();
                self.line(format!("  {outcome} · {name}"));
            }
            Progress::CheckFinished { .. } | Progress::BlockProgress { .. } => (),
        }
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(message) => {
            eprintln!("dsp-quality: {message}");
            ExitCode::from(2)
        }
    }
}

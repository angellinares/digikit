//! Declarative effect sound checks and their report evidence.

mod check;
mod input;

use crate::{
    fx::FxRig,
    placement::FxBuild,
    progress::{CasePlan, Observer, Progress, case_id},
    py_random::PyRandom,
};
use check::{Check, check_result};
use input::Input;
use serde::Deserialize;
use serde_json::{Value, json};
use sharc_native::GenCore;
use std::path::Path;

const FS: f64 = 48_000.0;
const DEFAULT_SEED: u64 = 0xd1617;
const DEFAULT_MIX: u32 = 1.0_f32.to_bits();

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CaseFile {
    case: Vec<toml::Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    #[serde(default)]
    input: Input,
    #[serde(default = "default_steps")]
    step: Vec<Step>,
    #[serde(default)]
    check: Vec<Check>,
    #[serde(default)]
    observe: Observe,
    #[serde(default = "default_seed")]
    seed: u64,
    #[serde(default)]
    mix: Option<u32>,
    #[serde(default)]
    state_fill: Option<u32>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Observe {
    #[default]
    Scratch,
    Master,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    #[serde(default = "one_block")]
    blocks: usize,
    #[serde(default)]
    params_f32: Vec<f32>,
    #[serde(default)]
    mix: Option<u32>,
}

fn default_seed() -> u64 {
    DEFAULT_SEED
}

fn one_block() -> usize {
    1
}

fn default_steps() -> Vec<Step> {
    vec![Step {
        blocks: 1,
        params_f32: Vec::new(),
        mix: None,
    }]
}

struct DeclaredCase {
    case: Case,
    settings: Value,
    checks: Vec<Value>,
}

impl DeclaredCase {
    fn parse(declaration: toml::Value) -> Result<Self, String> {
        let case: Case = declaration
            .clone()
            .try_into()
            .map_err(|err: toml::de::Error| err.to_string())?;
        if case.seed >= (1 << 53) {
            return Err(format!(
                "PyRandom: seed {} is not a non-negative integer",
                case.seed
            ));
        }
        if case.step.iter().any(|step| step.params_f32.len() > 8) {
            return Err("effect cases support up to eight parameters per step".into());
        }

        let mut raw = serde_json::to_value(declaration).map_err(|err| err.to_string())?;
        let settings = raw.as_object_mut().expect("the decoded case is a table");
        settings.remove("name");
        let checks = settings
            .remove("check")
            .and_then(|checks| checks.as_array().cloned())
            .unwrap_or_default();
        settings.entry("step").or_insert_with(|| json!([{}]));
        settings
            .entry("input")
            .or_insert_with(|| json!({ "kind": "silence" }));
        settings.insert("seed".into(), json!(case.seed));
        Ok(Self {
            case,
            settings: raw,
            checks,
        })
    }
}

pub(crate) struct Cases {
    entries: Vec<(String, Result<DeclaredCase, String>)>,
}

impl Cases {
    pub(crate) fn parse(contents: &str) -> Result<Self, String> {
        let file: CaseFile = toml::from_str(contents).map_err(|err| err.to_string())?;
        let entries = file
            .case
            .into_iter()
            .map(|declaration| {
                let name = declaration
                    .get("name")
                    .and_then(toml::Value::as_str)
                    .unwrap_or("Unnamed case")
                    .to_owned();
                (name, DeclaredCase::parse(declaration))
            })
            .collect();
        Ok(Self { entries })
    }

    pub(crate) fn plans<'a>(
        &'a self,
        file: &'a str,
        device: &'a str,
    ) -> impl Iterator<Item = CasePlan> + 'a {
        self.entries
            .iter()
            .enumerate()
            .map(move |(index, (name, declaration))| {
                let case = declaration.as_ref().ok().map(|entry| &entry.case);
                CasePlan {
                    id: case_id(file, index),
                    name: name.clone(),
                    device: Some(device.into()),
                    tap: case.map(|case| case.tap().into()),
                    total_blocks: case.and_then(|case| case.total_blocks().ok()),
                    check_names: case
                        .map(|case| {
                            std::iter::once("implicit rules")
                                .chain(case.check.iter().map(Check::name))
                                .map(str::to_owned)
                                .collect()
                        })
                        .unwrap_or_default(),
                }
            })
    }

    pub(crate) fn run(
        &self,
        file: &str,
        fixture_dir: &Path,
        built: &FxBuild,
        core: &'static GenCore,
        module: &crate::QualityModule,
        progress: &mut Observer<'_>,
    ) -> Vec<Value> {
        self.entries.iter().enumerate().map(|(index, (name, declaration))| {
            let id = case_id(file, index);
            progress.start_case(&id);
            let result = match declaration {
                Ok(case) => case.run(fixture_dir, built, core, module, progress, &id),
                Err(message) => {
                    json!({"case": name, "device": "fx", "tap": "fx", "status": "error", "checks": [], "message": message})
                }
            };
            progress.finish_case(&id, &result);
            result
        }).collect()
    }
}

impl DeclaredCase {
    fn run(
        &self,
        fixture_dir: &Path,
        built: &FxBuild,
        core: &'static GenCore,
        module: &crate::QualityModule,
        progress: &mut Observer<'_>,
        id: &str,
    ) -> Value {
        let Self {
            case,
            settings,
            checks,
        } = self;
        let mut detail = json!({
            "case": case.name,
            "device": "fx",
            "tap": case.tap(),
            "settings": settings,
            "status": "error",
            "checks": [],
        });
        let trace = match case.render(
            fixture_dir,
            built,
            core,
            &module.process(),
            &module.desc(),
            |completed, total| {
                progress.blocks(id, completed, total);
            },
        ) {
            Ok(trace) => trace,
            Err(message) => {
                detail["message"] = json!(message);
                return detail;
            }
        };
        let implicit = check_result(
            &case.name,
            "implicit rules",
            trace.implicit_failure.clone(),
            json!({ "passed": trace.implicit_failure.is_none() }),
            json!({ "passed": true }),
        );
        let results: Vec<_> = std::iter::once(implicit)
            .chain(
                case.check
                    .iter()
                    .zip(checks.iter().cloned())
                    .map(|(check, expected)| {
                        check.evaluate(&case.name, module.id(), &trace, fixture_dir, expected)
                    }),
            )
            .enumerate()
            .map(|(index, check)| {
                progress.emit(|| Progress::CheckFinished {
                    id: id.into(),
                    index,
                    check: check.clone(),
                });
                check
            })
            .collect();
        detail["status"] = json!(if results.iter().any(|check| check["ok"] == false) {
            "fail"
        } else if trace.output.is_empty() {
            "skip"
        } else {
            "pass"
        });
        if trace.output.is_empty() {
            detail["message"] = json!("The rig returned no blocks.");
        }
        detail["checks"] = json!(results);
        detail["linkedSha256"] = json!(built.hash());
        detail["counts"] = json!({
            "blocks": trace.output.len(),
            "instructionUnit": "rig-instruction",
            "instructionScope": "FX adapter call",
            "totalInstructions": trace.instructions.iter().sum::<u64>(),
            "firstBlockInstructions": trace.instructions.first(),
            "worstBlockInstructions": trace.instructions.iter().max(),
        });
        detail
    }
}

#[derive(Default)]
struct Trace {
    output: Vec<[f32; 64]>,
    input: Vec<[f32; 64]>,
    master: Vec<[f32; 64]>,
    desc: [u32; 6],
    declared_words: usize,
    state: Option<Vec<Option<u32>>>,
    implicit_failure: Option<String>,
    instructions: Vec<u64>,
}

impl Case {
    fn tap(&self) -> &'static str {
        match self.observe {
            Observe::Master => "fx-master",
            Observe::Scratch => "fx-scratch",
        }
    }

    fn total_blocks(&self) -> Result<usize, &'static str> {
        self.step.iter().try_fold(0_usize, |total, step| {
            total.checked_add(step.blocks).ok_or("too many blocks")
        })
    }

    fn render(
        &self,
        fixture_dir: &Path,
        built: &FxBuild,
        core: &'static GenCore,
        process: &str,
        desc: &str,
        mut blocks: impl FnMut(usize, usize),
    ) -> Result<Trace, String> {
        let table = self.input.read_table(fixture_dir)?;
        let first = self.step.first().ok_or("the case has no steps")?;
        let mut rig = FxRig::open(
            core,
            built,
            process,
            desc,
            &first.params_f32,
            self.mix.unwrap_or(DEFAULT_MIX),
            true,
        )?;
        if let Some(word) = self.state_fill {
            rig.fill_state(word)?;
        }
        let mut trace = Trace {
            desc: rig.desc(),
            declared_words: (rig.state_bytes() / 4) as usize,
            ..Trace::default()
        };
        let total = self.total_blocks()?;
        let mut rng = PyRandom::new(self.seed);
        for step in &self.step {
            rig.set_params(&step.params_f32)?;
            if let Some(mix) = step.mix {
                rig.set_mix(mix)?;
            }
            for _ in 0..step.blocks {
                let k = trace.output.len();
                let input = self.input.block(k, table.as_deref(), &mut rng)?;
                let block = rig.block(&input, None, k == total - 1)?;
                trace.input.push(input);
                trace.master.push(block.master);
                trace.output.push(match self.observe {
                    Observe::Master => block.master,
                    Observe::Scratch => block.scratch,
                });
                if let Some(state) = block.state {
                    trace.state = Some(state);
                }
                if trace.implicit_failure.is_none() {
                    trace.implicit_failure = block
                        .implicit_failure
                        .map(|why| format!("{} block {k}: {why}", self.name));
                }
                trace.instructions.push(block.instructions);
                blocks(k + 1, total);
            }
        }
        Ok(trace)
    }
}

/// Evaluate one declarative check of the rig's vocabulary on a single signal (one channel, 32-frame blocks; a partial last block is dropped).
/// The result is the report entry of a rig check (`ok`, `message`, `observed`, `expected`).
pub(crate) fn evaluate_signal_check(spec: Value, signal: &[f32]) -> Result<Value, String> {
    let check: Check = serde_json::from_value(spec.clone()).map_err(|err| err.to_string())?;
    let trace = Trace {
        output: signal
            .chunks_exact(32)
            .map(|chunk| {
                let mut block = [0.0; 64];
                block[..32].copy_from_slice(chunk);
                block
            })
            .collect(),
        ..Trace::default()
    };
    Ok(check.evaluate("", "", &trace, Path::new(""), spec))
}

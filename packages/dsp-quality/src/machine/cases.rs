//! Authored machine cases rendered by the SHARC voice adapter.

mod check;
mod signal;

use super::{
    MachineRig, placement::MachineBuild, record_word_address, sample_pool::Pool, spec::MachineSpec,
};
use crate::progress::{Observer, Progress};
use serde::Deserialize;
use serde_json::{Value, json};
use sharc_native::GenCore;
use std::{collections::BTreeMap, path::Path};

const FILL_SEED: u32 = 0x5eed1234;

#[derive(Deserialize)]
struct CaseFile {
    case: Vec<toml::Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Declaration {
    name: String,
    /// `devices` is the same key (the one the device-literal check lets a file hold)
    #[serde(alias = "devices")]
    device: Option<Vec<String>>,
    #[serde(default)]
    context: Context,
    poison: Option<bool>,
    #[serde(rename = "poison_reason")]
    _poison_reason: Option<String>,
    #[serde(default)]
    track: u32,
    #[serde(default)]
    right: bool,
    #[serde(default)]
    pool: Vec<Pool>,
    pool_ctl: Option<String>,
    #[serde(default = "default_steps")]
    step: Vec<Step>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "lowercase")]
enum Context {
    Friendly,
    #[default]
    Hostile,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    note: Option<f64>,
    vel: Option<u32>,
    #[serde(default)]
    params: BTreeMap<String, i64>,
    #[serde(default = "one_block")]
    blocks: usize,
    trigger: Option<bool>,
    #[serde(default)]
    release: bool,
    #[serde(default)]
    pokes: Vec<(String, i32, i64)>,
    record_word: Option<i64>,
}

fn one_block() -> usize {
    1
}

fn default_steps() -> Vec<Step> {
    vec![Step {
        note: None,
        vel: None,
        params: BTreeMap::new(),
        blocks: 1,
        trigger: None,
        release: false,
        pokes: Vec::new(),
        record_word: None,
    }]
}

pub(crate) struct MachineCase {
    case: Declaration,
    settings: Value,
    checks: Vec<Value>,
}

pub(crate) fn parse(contents: &str) -> Result<Vec<(String, Result<MachineCase, String>)>, String> {
    let file: CaseFile = toml::from_str(contents).map_err(|err| err.to_string())?;
    Ok(file
        .case
        .into_iter()
        .map(|mut declaration| {
            let name = declaration
                .get("name")
                .and_then(toml::Value::as_str)
                .unwrap_or("Unnamed case")
                .to_owned();
            let result = (|| {
                let table = declaration
                    .as_table_mut()
                    .ok_or("the case must be a table")?;
                let checks = match table.remove("check") {
                    Some(toml::Value::Array(checks)) => checks
                        .into_iter()
                        .map(|check| serde_json::to_value(check).map_err(|err| err.to_string()))
                        .collect::<Result<Vec<_>, _>>()?,
                    Some(_) => return Err("the checks must be an array".into()),
                    None => Vec::new(),
                };
                let case: Declaration = declaration
                    .clone()
                    .try_into()
                    .map_err(|err: toml::de::Error| err.to_string())?;
                let mut settings =
                    serde_json::to_value(declaration).map_err(|err| err.to_string())?;
                let settings_table = settings
                    .as_object_mut()
                    .expect("the decoded case is a table");
                settings_table.remove("name");
                settings_table.entry("step").or_insert_with(|| json!([{}]));
                Ok(MachineCase {
                    case,
                    settings,
                    checks,
                })
            })();
            (name, result)
        })
        .collect())
}

impl MachineCase {
    pub(crate) fn requested_devices(&self) -> Option<&[String]> {
        self.case.device.as_deref()
    }

    pub(crate) fn tap(&self) -> &'static str {
        if self.case.right {
            "voice-stereo"
        } else {
            "voice"
        }
    }

    pub(crate) fn total_blocks(&self) -> Result<usize, &'static str> {
        self.case.step.iter().try_fold(0_usize, |total, step| {
            total.checked_add(step.blocks).ok_or("too many blocks")
        })
    }

    pub(crate) fn check_names(&self) -> Vec<String> {
        std::iter::once("implicit rules")
            .chain(self.case.poisoned().then_some("initial state"))
            .chain(self.checks.iter().map(check::kind))
            .map(str::to_owned)
            .collect()
    }

    pub(crate) fn settings(&self) -> &Value {
        &self.settings
    }

    pub(crate) fn run(
        &self,
        fixture_dir: &Path,
        spec: &MachineSpec,
        built: &MachineBuild,
        core: &'static GenCore,
        progress: &mut Observer<'_>,
        id: &str,
    ) -> Value {
        let case = &self.case;
        let mut detail = json!({
            "case": case.name,
            "device": spec.device,
            "tap": self.tap(),
            "settings": self.settings,
            "status": "error",
            "checks": [],
        });
        let trace = match self.render(fixture_dir, spec, built, core, None, |completed, total| {
            progress.blocks(id, completed, total);
        }) {
            Ok(trace) => trace,
            Err(message) => {
                detail["message"] = json!(message);
                return detail;
            }
        };
        detail["counts"] = trace.counts();
        detail["linkedSha256"] = json!(built.hash());
        let mut results = Vec::new();
        let mut add = |check: Value| {
            progress.emit(|| Progress::CheckFinished {
                id: id.into(),
                index: results.len(),
                check: check.clone(),
            });
            results.push(check);
        };
        add(check::result(
            &case.name,
            &spec.device,
            "implicit rules",
            trace.implicit_failure.clone(),
            json!({ "passed": trace.implicit_failure.is_none() }),
            json!({ "passed": true }),
        ));
        if case.poisoned() {
            let other =
                match self.render(fixture_dir, spec, built, core, Some(FILL_SEED), |_, _| {}) {
                    Ok(trace) => trace,
                    Err(message) => {
                        detail["message"] = json!(message);
                        detail["checks"] = json!(results);
                        return detail;
                    }
                };
            detail["seededFillCounts"] = other.counts();
            let (failure, observed) = trace.state_dependence(&other);
            add(check::result(
                &case.name,
                &spec.device,
                "initial state",
                failure,
                observed,
                json!({ "outputEqual": true, "seed": FILL_SEED }),
            ));
        }
        for declaration in &self.checks {
            add(check::evaluate(
                &case.name,
                spec,
                &trace,
                fixture_dir,
                declaration,
            ));
        }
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
        detail
    }

    fn render(
        &self,
        fixture_dir: &Path,
        spec: &MachineSpec,
        built: &MachineBuild,
        core: &'static GenCore,
        fill_seed: Option<u32>,
        mut blocks: impl FnMut(usize, usize),
    ) -> Result<Trace, String> {
        let total = self.total_blocks()?;
        let case = &self.case;
        let mut rig = if case.poisoned() {
            MachineRig::open(core, spec, built, case.track, fill_seed)?
        } else {
            MachineRig::open_zeroed(core, spec, built, case.track)?
        };
        let data = |symbol: Option<&str>| -> Result<u32, String> {
            let symbol = symbol.ok_or("the case needs a sample-pool symbol")?;
            built
                .data
                .get(symbol)
                .copied()
                .ok_or_else(|| format!("the image has no data symbol {symbol}"))
        };
        for pool in &case.pool {
            pool.setup(
                &mut rig,
                fixture_dir,
                data(spec.sample_records.as_deref())? / 4,
            )?;
        }
        let first_entry = case.pool.first();
        let mut extra = vec![(built.state, 6)];
        if let Some(ctl) = case.pool_ctl.as_deref() {
            let index = first_entry.map_or(0, |entry| entry.index);
            extra.push((data(Some(ctl))? + 16 * index + 4, 1));
        }

        let mut trace = Trace::default();
        for (si, step) in case.step.iter().enumerate() {
            for (target, offset, value) in &step.pokes {
                let entry = first_entry.ok_or("a poke of rec or ctl needs a pool entry")?;
                let base = match target.as_str() {
                    "rec" => data(spec.sample_records.as_deref())? / 4 + 8 * entry.index,
                    "ctl" => data(case.pool_ctl.as_deref())? / 4 + 4 * entry.index,
                    _ => return Err(format!("unknown poke target {target}")),
                };
                rig.poke(base.wrapping_add_signed(*offset), *value as u32);
            }
            for (id, &word) in &step.params {
                rig.set_param(id, word as u32)?;
            }
            if si == 0 || step.note.is_some() || step.vel.is_some() {
                rig.set_note(step.note.unwrap_or(60.0), step.vel.unwrap_or(100));
            }
            if let Some(word) = step.record_word {
                rig.poke(record_word_address(rig.voice()), word as u32);
            }
            if step.release {
                rig.release();
            }
            let trigger = step.trigger.unwrap_or(!step.release);
            for k in 0..step.blocks {
                if k == 0 && trigger {
                    rig.trigger();
                }
                let block = rig.block(matches!(case.context, Context::Friendly), &extra)?;
                let index = trace.output.len();
                if case.right {
                    trace.right.push(rig.odd_block()?);
                }
                if trace.implicit_failure.is_none() {
                    let count = block
                        .extra
                        .get(1)
                        .and_then(|words| words.first())
                        .copied()
                        .flatten()
                        .unwrap_or(0);
                    let failure = if count != 0 {
                        Some(format!("the pool's count word is {count}, not 0"))
                    } else {
                        block.implicit_failure
                    };
                    trace.implicit_failure =
                        failure.map(|failure| format!("{} block {index}: {failure}", case.name));
                }
                trace.output.push(block.samples);
                trace
                    .cursor
                    .push(block.extra.into_iter().next().unwrap_or_default());
                trace.instructions.push(block.instructions);
                trace.active.push(block.active);
                blocks(index + 1, total);
            }
        }
        Ok(trace)
    }
}

impl Declaration {
    fn poisoned(&self) -> bool {
        self.poison != Some(false)
    }
}

#[derive(Default)]
struct Trace {
    output: Vec<[f32; 32]>,
    right: Vec<[f32; 32]>,
    cursor: Vec<Vec<Option<u32>>>,
    instructions: Vec<u64>,
    active: Vec<u32>,
    implicit_failure: Option<String>,
}

impl Trace {
    fn counts(&self) -> Value {
        json!({
            "blocks": self.output.len(),
            "instructionUnit": "rig-instruction",
            "instructionScope": if self.right.is_empty() { "voice call" } else { "primary voice only" },
            "totalInstructions": self.instructions.iter().sum::<u64>(),
            "firstBlockInstructions": self.instructions.first(),
            "worstBlockInstructions": self.instructions.iter().max(),
        })
    }

    fn state_dependence(&self, other: &Self) -> (Option<String>, Value) {
        for (channel, a, b) in [
            ("out", &self.output, &other.output),
            ("right", &self.right, &other.right),
        ] {
            for block in 0..a.len().max(b.len()) {
                for sample in 0..32 {
                    let nan = a.get(block).map(|row| row[sample]);
                    let seeded = b.get(block).map(|row| row[sample]);
                    let word = |v: f32| {
                        if v.is_nan() {
                            f32::NAN.to_bits()
                        } else {
                            v.to_bits()
                        }
                    };
                    if nan.map(word) != seeded.map(word) {
                        let shown = |v: Option<f32>| {
                            v.map_or_else(|| "undefined".into(), |v| v.to_string())
                        };
                        let failure = format!(
                            "the output depends on the initial state: {channel} block {block} sample {sample} is {} with NaN words and {} with a seeded integer fill",
                            shown(nan),
                            shown(seeded),
                        );
                        return (
                            Some(failure),
                            json!({
                                "outputEqual": false, "channel": channel, "block": block, "sample": sample,
                                "nanFill": nan, "seededFill": seeded,
                            }),
                        );
                    }
                }
            }
        }
        (None, json!({ "outputEqual": true }))
    }
}

//! Execute the shared FX conformance matrix through the native master hook.

mod matrix;

#[cfg(test)]
mod tests;

use device_profile::Registry;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sharc_native::GenCore;

use crate::{
    QualityModule,
    fx::FxRig,
    placement::FxBuild,
    progress::{CasePlan, Observer, Progress, Stage, case_id},
    py_random::PyRandom,
    source::read,
};
use matrix::{Case, Matrix, parameter_word};

const FILE: &str = "packages/sharc-rig-kit/src/fx-baseline.toml";
const SEED: u64 = 0xd1617;
const ADAPTER_BUDGET: u64 = 900;
const MASTER_BOUND: f32 = 8.0;
const HOOK_HEALTH: &str = "hook health";
const MASTER_PEAK: &str = "master peak";
const INSTRUCTION_BUDGET: &str = "instruction budget";

pub(crate) fn run(
    built: &FxBuild,
    core: &'static GenCore,
    module: &QualityModule,
    device: &str,
    progress: &mut Observer<'_>,
) -> Result<Value, String> {
    let contents = read(&module.root().join(FILE))?;
    let matrix: Matrix = toml::from_str(&contents).map_err(|err| format!("{FILE}: {err}"))?;
    let effect_budget = effect_budget()?;
    let knobs = module.knob_ranges()?;
    let linked = built.hash();
    let process = module.process();
    let desc = module.desc();
    let open = || FxRig::open(core, built, &process, &desc, &[], 1.0_f32.to_bits(), true);
    let rig = open()?;
    let n_params = rig.desc()[2] as usize;
    let cases = matrix
        .cases(n_params)
        .map_err(|err| format!("{FILE}: {err}"))?;
    progress.emit(|| Progress::CaseList {
        section: Stage::Baseline,
        cases: cases
            .iter()
            .enumerate()
            .map(|(index, case)| CasePlan {
                id: case_id(FILE, index),
                name: case.name.clone(),
                device: Some(device.into()),
                tap: Some("fx-master".into()),
                total_blocks: Some(case.blocks),
                check_names: [HOOK_HEALTH, MASTER_PEAK, INSTRUCTION_BUDGET]
                    .map(str::to_owned)
                    .to_vec(),
            })
            .collect(),
    });
    let mut first_rig = Some(rig);
    let cases: Vec<_> = cases
        .into_iter()
        .enumerate()
        .map(|(index, case)| {
            let id = case_id(FILE, index);
            progress.start_case(&id);
            let rig = first_rig.take().map_or_else(open, Ok);
            let result = case_result(
                &case,
                rig,
                &knobs,
                effect_budget,
                &linked,
                device,
                |completed| {
                    progress.blocks(&id, completed, case.blocks);
                },
            );
            progress.finish_case(&id, &result);
            result
        })
        .collect();
    let passed = cases.iter().all(|case| case["status"] == "pass");
    Ok(json!({
        "status": if passed { "pass" } else { "fail" },
        "file": FILE,
        "sha256": format!("{:x}", Sha256::digest(contents.as_bytes())),
        "linkedSha256": linked,
        "device": device,
        "nParams": n_params,
        "budget": {"effect": effect_budget, "adapter": ADAPTER_BUDGET},
        "cases": cases,
    }))
}

fn effect_budget() -> Result<u64, String> {
    let registry = Registry::embedded().map_err(|err| err.to_string())?;
    let fx_max = patchkit::devdata::all()
        .iter()
        .filter(|device| {
            device.digikit_id.is_some()
                && registry
                    .card_layout(&device.short)
                    .is_some_and(|card| card.store.is_some())
        })
        .filter_map(|device| device.fx_slots)
        .max()
        .filter(|&slots| slots > 0)
        .ok_or("no FX slots in the device registry")?;
    let budgets =
        patchkit::budget_cli::budget_json(&[], Some(fx_max), dkprof::budget::DEFAULT_BUDGET_PCT)
            .map_err(|err| err.to_string())?;
    budgets["fx_budget"]
        .as_u64()
        .ok_or_else(|| "no FX instruction budget".into())
}

fn case_result(
    case: &Case,
    rig: Result<FxRig, String>,
    knobs: &[[f32; 2]],
    effect_budget: u64,
    linked: &str,
    device: &str,
    blocks: impl FnMut(usize),
) -> Value {
    let budget = effect_budget + ADAPTER_BUDGET;
    let mut result = json!({
        "case": case.name,
        "group": case.group,
        "device": device,
        "tap": "fx-master",
        "status": "error",
        "settings": {
            "input": case.signal.name(),
            "blocks": case.blocks,
            "parameters": case.words.settings(),
            "toggleEvery": case.toggle,
            "seed": SEED,
        },
        "linkedSha256": linked,
        "checks": [],
    });
    let trace = match rig.and_then(|mut rig| run_case(case, &mut rig, knobs, budget, blocks)) {
        Ok(trace) => trace,
        Err(message) => {
            result["message"] = json!(message);
            return result;
        }
    };
    let checks = report_checks(case, device, &trace, effect_budget);
    result["status"] = json!(if checks.iter().all(|check| check["ok"] == true) {
        "pass"
    } else {
        "fail"
    });
    result["checks"] = json!(checks);
    result["steady"] = json!(trace.steady.unwrap_or(0));
    result["counts"] = json!({
        "blocks": trace.blocks,
        "instructionUnit": "rig-instruction",
        "instructionScope": "FX adapter call",
        "totalInstructions": trace.total,
        "firstBlockInstructions": trace.first,
        "worstBlockInstructions": trace.worst,
    });
    result
}

fn report_checks(case: &Case, device: &str, trace: &Trace, effect_budget: u64) -> Vec<Value> {
    let mut checks = vec![evidence(
        case,
        device,
        HOOK_HEALTH,
        trace.hook_failure.as_deref(),
        json!({"checkedBlocks": trace.blocks}),
        json!({"returned": true, "registersRestored": true, "guardFaults": 0, "foreignStores": 0}),
    )];
    if trace.master_blocks == case.blocks || trace.master_failure.is_some() {
        checks.push(evidence(
            case,
            device,
            MASTER_PEAK,
            trace.master_failure.as_deref(),
            json!({"checkedBlocks": trace.master_blocks, "peak": trace.master_peak}),
            json!({"bound": MASTER_BOUND, "finite": true}),
        ));
    }
    if trace.budget_blocks == case.blocks || trace.budget_failure.is_some() {
        checks.push(evidence(
            case,
            device,
            INSTRUCTION_BUDGET,
            trace.budget_failure.as_deref(),
            json!({"checkedBlocks": trace.budget_blocks, "worstInstructions": trace.steady}),
            json!({"limit": effect_budget + ADAPTER_BUDGET, "effect": effect_budget, "adapter": ADAPTER_BUDGET}),
        ));
    }
    checks
}

#[derive(Default)]
struct Trace {
    blocks: usize,
    total: u64,
    first: Option<u64>,
    worst: Option<u64>,
    steady: Option<u64>,
    master_blocks: usize,
    master_peak: Option<f32>,
    budget_blocks: usize,
    hook_failure: Option<String>,
    master_failure: Option<String>,
    budget_failure: Option<String>,
}

fn run_case(
    case: &Case,
    rig: &mut FxRig,
    knobs: &[[f32; 2]],
    budget: u64,
    mut blocks: impl FnMut(usize),
) -> Result<Trace, String> {
    let mut signal_rng = PyRandom::new(SEED);
    let mut context_rng = PyRandom::new(SEED);
    let mut param_rng = case.words.seed().map(PyRandom::new);
    let mut trace = Trace::default();
    let mut enabled = true;
    let mut words = vec![0; rig.desc()[2] as usize];

    for k in 0..case.blocks {
        for (j, word) in words.iter_mut().enumerate() {
            let raw = case.words.raw(k, j, &mut param_rng);
            *word = parameter_word(raw, knobs.get(j));
        }
        rig.set_param_words(&words)?;
        if case
            .toggle
            .is_some_and(|interval| k != 0 && k % interval.get() as usize == 0)
        {
            enabled = !enabled;
            rig.set_enabled(enabled)?;
        }
        let input = case.signal.block(k, &mut signal_rng);
        rig.draw_hostile_context(&mut context_rng);
        let block = rig.block(&input, None, false)?;
        trace.blocks += 1;
        trace.total += block.instructions;
        trace.first.get_or_insert(block.instructions);
        trace.worst = trace.worst.max(Some(block.instructions));
        blocks(trace.blocks);

        if let Some(why) = block.implicit_failure {
            trace.hook_failure = Some(format!("Block {k} ({why})"));
            break;
        }
        trace.master_blocks += 1;
        for (index, &sample) in block.master.iter().enumerate() {
            if sample.is_finite() {
                let peak = trace.master_peak.unwrap_or(0.0).max(sample.abs());
                trace.master_peak = Some(peak);
            }
            if !sample.is_finite() || sample.abs() > MASTER_BOUND {
                trace.master_failure =
                    Some(format!("Master sample {index} of block {k} is {sample}"));
                break;
            }
        }
        if trace.master_failure.is_some() {
            break;
        }

        trace.budget_blocks += 1;
        trace.steady = trace.steady.max(Some(block.instructions));
        if block.instructions > budget {
            trace.budget_failure = Some(format!(
                "Block {k} used {} instructions with a limit of {budget}",
                block.instructions
            ));
            break;
        }
    }
    Ok(trace)
}

fn evidence(
    case: &Case,
    device: &str,
    kind: &str,
    failure: Option<&str>,
    observed: Value,
    expected: Value,
) -> Value {
    json!({
        "case": case.name,
        "device": device,
        "kind": kind,
        "ok": failure.is_none(),
        "message": failure.unwrap_or_default(),
        "observed": observed,
        "expected": expected,
    })
}

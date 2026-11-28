//! Machine block checks and the corresponding quality report evidence.

use serde_json::{Value, json};

use crate::machine::{MachineBlock, placement::MachineBuild, spec::MachineSpec};

use super::{
    SEED, TAP,
    matrix::{Case, Kind, Row, Voice},
};

pub(super) const HEALTH: &str = "voice health";
pub(super) const OUTPUT: &str = "voice peak";
pub(super) const BUDGET: &str = "instruction budget";
pub(super) const OWNERSHIP: &str = "polyphonic write ownership";
const LEVEL_BOUND: f32 = 8.0;
const STEP_LIMIT: u32 = 400_000;

#[derive(serde::Serialize)]
pub(super) struct Budget {
    voice_block: u64,
    note_on_block: u64,
    headroom: u64,
}

impl Budget {
    pub(super) fn load(spec: &MachineSpec, built: &MachineBuild) -> Result<Self, String> {
        let budgets = patchkit::budget_cli::budget_json(
            &[&spec.device],
            None,
            dkprof::budget::DEFAULT_BUDGET_PCT,
        )
        .map_err(|err| err.to_string())?;
        let budget = &budgets["devices"][&spec.device];
        let field = |key: &str| {
            budget[key]
                .as_u64()
                .ok_or_else(|| format!("no {key} instruction budget for {}", spec.device))
        };
        let headroom = field("headroom")?;
        let voices = u64::from(built.desc.get(3).copied().unwrap_or(0));
        let voice_block = if (1..16).contains(&voices) {
            headroom / voices
        } else {
            field("voice_block")?
        };
        Ok(Self {
            voice_block,
            note_on_block: field("note_on_block")?,
            headroom,
        })
    }
}

#[derive(Default)]
pub(super) struct Trace {
    pub(super) blocks: usize,
    pub(super) health_failure: Option<String>,
    peak_failure: Option<String>,
    budget_failure: Option<String>,
    peak_blocks: usize,
    budget_blocks: usize,
    calls: usize,
    total: u64,
    first: Option<u64>,
    worst: Option<u64>,
    steady: u64,
    noteon: u64,
    peak: Option<f32>,
}

impl Trace {
    fn count(&mut self, block: &MachineBlock) {
        self.calls += 1;
        self.total += block.instructions;
        self.first.get_or_insert(block.instructions);
        self.worst = self.worst.max(Some(block.instructions));
    }

    pub(super) fn voice(
        &mut self,
        case: &Case,
        voice: &Voice,
        k: usize,
        words: &Row,
        block: &MachineBlock,
        note_on: bool,
        budget: &Budget,
    ) -> bool {
        let location = || {
            let words = if words.is_empty() {
                "(no parameters)".into()
            } else {
                words
                    .iter()
                    .map(|(id, word)| format!("{id}=0x{word:x}"))
                    .collect::<Vec<_>>()
                    .join(" ")
            };
            format!(
                "case {}/{} block {k}: note {} velocity {} words [{words}]",
                case.group, case.name, voice.note, voice.velocity
            )
        };
        self.blocks += 1;
        self.count(block);
        if let Some(why) = health_failure(block) {
            self.health_failure = Some(format!("{}: {why}", location()));
            return false;
        }

        self.peak_blocks += 1;
        if let Some(index) = block.samples.iter().position(|sample| !sample.is_finite()) {
            let sample = block.samples[index];
            self.peak_failure = Some(format!(
                "{}: output sample {index} of 32 is {sample} (not finite)",
                location()
            ));
            return false;
        }
        for (index, &sample) in block.samples.iter().enumerate() {
            self.peak = Some(self.peak.unwrap_or(0.0).max(sample.abs()));
            if sample.abs() > LEVEL_BOUND {
                self.peak_failure = Some(format!(
                    "{}: output sample {index} is {sample}, above the level bound {LEVEL_BOUND:.1}",
                    location()
                ));
                return false;
            }
        }

        self.budget_blocks += 1;
        let (worst, limit, kind) = if note_on {
            (&mut self.noteon, budget.note_on_block, "note-on block")
        } else {
            (&mut self.steady, budget.voice_block, "steady block")
        };
        *worst = (*worst).max(block.instructions);
        if block.instructions > limit {
            self.budget_failure = Some(format!(
                "{}: {} instructions in a {kind}, budget {limit}",
                location(),
                block.instructions
            ));
            return false;
        }
        true
    }

    pub(super) fn poly(&mut self, k: usize, track: u32, block: &MachineBlock) -> bool {
        self.count(block);
        if !block.returned || !block.foreign.is_empty() {
            let why = if block.foreign.is_empty() {
                "the call did not return".into()
            } else {
                block.foreign.join("; ")
            };
            self.health_failure = Some(format!(
                "block {k} voice {track}: the module wrote memory it does not own ({why})"
            ));
            return false;
        }
        true
    }
}

fn health_failure(block: &MachineBlock) -> Option<String> {
    if !block.returned {
        return Some(format!(
            "the call did not return to the caller within {STEP_LIMIT} steps (halt {} at 0x{:x}, {} instructions)",
            block.halt, block.final_pc, block.instructions,
        ));
    }
    if block.faults != 0 {
        return Some(format!(
            "the runtime guard stepped in ({} fault(s) counted)",
            block.faults
        ));
    }
    if !block.foreign.is_empty() {
        return Some(format!(
            "the module wrote memory it does not own ({})",
            block.foreign.join("; ")
        ));
    }
    if !block.context_bad.is_empty() {
        return Some(format!(
            "the context registers {} did not come back as they went in",
            block.context_bad.join(",")
        ));
    }
    None
}

pub(super) fn result(
    case: &Case,
    spec: &MachineSpec,
    built: &MachineBuild,
    budget: &Budget,
    trace: Result<Trace, String>,
) -> Value {
    let settings = match &case.kind {
        Kind::Voice(voice) => json!({
            "note": voice.note,
            "velocity": voice.velocity,
            "parameters": voice.words.settings(),
            "retriggerEvery": voice.retrigger,
            "sample": voice.sample,
        }),
        Kind::Poly { notes, shape } => json!({
            "notes": notes,
            "secondVoiceBlock": shape.second_voice_block,
            "maxBlock": shape.max_block,
            "minBlock": shape.min_block,
        }),
    };
    let mut result = json!({
        "case": case.name,
        "group": case.group,
        "device": spec.device,
        "tap": TAP,
        "status": "error",
        "settings": settings,
        "linkedSha256": built.hash(),
        "checks": [],
    });
    result["settings"]["blocks"] = json!(case.blocks);
    result["settings"]["seed"] = json!(SEED);
    let trace = match trace {
        Ok(trace) => trace,
        Err(message) => {
            result["message"] = json!(message);
            return result;
        }
    };
    let check = |kind, failure: Option<&str>, observed, expected| {
        json!({
            "case": case.name,
            "device": spec.device,
            "kind": kind,
            "ok": failure.is_none(),
            "message": failure.unwrap_or_default(),
            "observed": observed,
            "expected": expected,
        })
    };
    let checks = match case.kind {
        Kind::Voice(_) => {
            let mut checks = vec![check(
                HEALTH,
                trace.health_failure.as_deref(),
                json!({"checkedBlocks": trace.blocks}),
                json!({"returned": true, "registersRestored": true, "guardFaults": 0, "foreignStores": 0}),
            )];
            if trace.peak_blocks == case.blocks || trace.peak_failure.is_some() {
                checks.push(check(
                    OUTPUT,
                    trace.peak_failure.as_deref(),
                    json!({"checkedBlocks": trace.peak_blocks, "peak": trace.peak}),
                    json!({"bound": LEVEL_BOUND, "finite": true}),
                ));
            }
            if trace.budget_blocks == case.blocks || trace.budget_failure.is_some() {
                checks.push(check(BUDGET, trace.budget_failure.as_deref(),
                    json!({"checkedBlocks": trace.budget_blocks, "worstSteadyInstructions": trace.steady, "worstNoteOnInstructions": trace.noteon}),
                    json!({"voiceBlock": budget.voice_block, "noteOnBlock": budget.note_on_block}),
                ));
            }
            checks
        }
        Kind::Poly { .. } => vec![check(
            OWNERSHIP,
            trace.health_failure.as_deref(),
            json!({"checkedBlocks": trace.blocks, "voiceCalls": trace.calls}),
            json!({"foreignStores": 0, "returned": true}),
        )],
    };
    result["status"] = json!(if checks.iter().all(|check| check["ok"] == true) {
        "pass"
    } else {
        "fail"
    });
    result["checks"] = json!(checks);
    result["steady"] = json!(trace.steady);
    result["noteon"] = json!(trace.noteon);
    result["counts"] = json!({
        "blocks": trace.blocks,
        "instructionUnit": "rig-instruction",
        "instructionScope": "voice call",
        "totalInstructions": trace.total,
        "firstBlockInstructions": trace.first,
        "worstBlockInstructions": trace.worst,
    });
    result
}

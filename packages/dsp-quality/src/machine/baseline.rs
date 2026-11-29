//! Execute the shared machine conformance cases through the native voice wrapper.

mod matrix;
mod trace;

use std::path::Path;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sharc_native::GenCore;

use crate::{
    machine::{
        MachineRig,
        placement::MachineBuild,
        sample_pool::{PLANE_L, PLANE_R, TOKEN, publish},
        spec::{Layout, MachineSpec},
    },
    progress::{CasePlan, Observer, case_id},
    py_random::PyRandom,
    source::read,
};
use matrix::{Case, Kind, Row, SampleSetup};
use trace::{BUDGET, Budget, HEALTH, OUTPUT, OWNERSHIP, Trace};

pub(crate) const FILE: &str = "packages/sharc-rig-kit/src/machine-baseline.toml";
const SEED: u64 = 0xd1617;
const TAP: &str = "voice";

pub(crate) struct Baseline {
    matrix: matrix::Matrix,
    sha256: String,
}

pub(crate) struct BaselineCases {
    cases: Vec<Case>,
    sha256: String,
}

impl Baseline {
    pub(crate) fn load(root: &Path) -> Result<Self, String> {
        let contents = read(&root.join(FILE))?;
        let matrix = toml::from_str(&contents).map_err(|err| format!("{FILE}: {err}"))?;
        Ok(Self {
            matrix,
            sha256: format!("{:x}", Sha256::digest(contents.as_bytes())),
        })
    }

    pub(crate) fn cases(&self, spec: &MachineSpec) -> Result<BaselineCases, String> {
        Ok(BaselineCases {
            cases: self
                .matrix
                .cases(spec)
                .map_err(|err| format!("{FILE}: {err}"))?,
            sha256: self.sha256.clone(),
        })
    }
}

impl BaselineCases {
    pub(crate) fn plans<'a>(&'a self, device: &'a str) -> impl Iterator<Item = CasePlan> + 'a {
        self.cases
            .iter()
            .enumerate()
            .map(move |(index, case)| CasePlan {
                id: id(device, index),
                name: case.name.clone(),
                device: Some(device.into()),
                tap: Some(TAP.into()),
                total_blocks: Some(case.blocks),
                check_names: match case.kind {
                    Kind::Voice(_) => vec![HEALTH.into(), OUTPUT.into(), BUDGET.into()],
                    Kind::Poly { .. } => vec![OWNERSHIP.into()],
                },
            })
    }

    pub(crate) fn run(
        &self,
        spec: &MachineSpec,
        built: &MachineBuild,
        core: &'static GenCore,
        progress: &mut Observer<'_>,
    ) -> Result<Value, String> {
        let budget = Budget::load(spec, built)?;
        let cases: Vec<_> = self
            .cases
            .iter()
            .enumerate()
            .map(|(index, case)| {
                let id = id(&spec.device, index);
                progress.start_case(&id);
                let trace = evaluate(case, spec, built, core, &budget, |completed| {
                    progress.blocks(&id, completed, case.blocks);
                });
                let result = trace::result(case, spec, built, &budget, trace);
                progress.finish_case(&id, &result);
                result
            })
            .collect();
        let passed = cases.iter().all(|case| case["status"] == "pass");
        Ok(json!({
            "status": if passed { "pass" } else { "fail" },
            "file": FILE,
            "sha256": self.sha256,
            "linkedSha256": built.hash(),
            "device": spec.device,
            "params": spec.params.iter().map(|p| &p.id).collect::<Vec<_>>(),
            "budget": budget,
            "cases": cases,
        }))
    }
}

fn id(device: &str, index: usize) -> String {
    case_id(&format!("{FILE}@{device}"), index)
}

fn evaluate(
    case: &Case,
    spec: &MachineSpec,
    built: &MachineBuild,
    core: &'static GenCore,
    budget: &Budget,
    mut progress: impl FnMut(usize),
) -> Result<Trace, String> {
    let mut rig = MachineRig::open(core, spec, built, 0, None)?;
    let mut trace = Trace::default();
    match &case.kind {
        Kind::Voice(voice) => {
            if let Some(sample) = voice.sample {
                publish_sample(&mut rig, spec, built, sample)?;
            }
            rig.set_note(f64::from(voice.note), u32::from(voice.velocity));
            let mut draw = voice.words.rows(spec);
            let mut words = Row::new();
            for k in 0..case.blocks {
                draw(k, &mut words);
                for (id, word) in &words {
                    rig.set_param(id, *word)?;
                }
                let trigger = voice.triggered(k);
                if trigger {
                    rig.trigger();
                }
                let note_on = trigger
                    || (k > 0 && matches!(spec.layout, Layout::Slot) && voice.triggered(k - 1));
                let block = rig.block(false, &[])?;
                let passed = trace.voice(case, voice, k, &words, &block, note_on, budget);
                progress(trace.blocks);
                if !passed {
                    break;
                }
            }
        }
        Kind::Poly { notes, shape } => {
            rig.select_track(0)?;
            rig.select_track(1)?;
            for k in 0..case.blocks {
                for track in [0, 1] {
                    rig.use_track(track);
                    if k >= shape.max_block {
                        for p in &spec.params {
                            rig.set_param(&p.id, if k >= shape.min_block { p.lo } else { p.hi })?;
                        }
                    }
                    let onset = shape.second_voice_block * track as usize;
                    if k == onset {
                        rig.set_note(f64::from(notes[track as usize]), 100);
                        rig.trigger();
                    }
                    if k < onset {
                        continue;
                    }
                    let block = rig.block(false, &[])?;
                    if !trace.poly(k, track, &block) {
                        break;
                    }
                }
                trace.blocks = k + 1;
                progress(trace.blocks);
                if trace.health_failure.is_some() {
                    break;
                }
            }
        }
    }
    Ok(trace)
}

fn publish_sample(
    rig: &mut MachineRig<'_>,
    spec: &MachineSpec,
    built: &MachineBuild,
    sample: SampleSetup,
) -> Result<(), String> {
    let symbol = spec
        .sample_records
        .as_deref()
        .ok_or("sample-pool case needs a records symbol")?;
    let records_word = built
        .data
        .get(symbol)
        .copied()
        .ok_or_else(|| format!("no sample-pool data symbol {symbol}"))?
        / 4;
    let noise = |seed| {
        let mut rng = PyRandom::new(seed);
        (0..sample.frames)
            .map(|_| (rng.rand_below(65536) as i32 - 32768) as u16)
            .collect::<Vec<_>>()
    };
    let left = noise(1);
    let stereo = (sample.channels == 2).then(|| noise(2));
    publish(
        rig,
        records_word,
        0,
        sample.source_rate,
        sample.channels,
        TOKEN,
        &left,
        stereo.as_deref().unwrap_or(&left),
        PLANE_L,
        PLANE_R,
    );
    Ok(())
}

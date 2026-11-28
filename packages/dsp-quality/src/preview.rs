use std::path::Path;

use serde_json::{Value, json};

use crate::{
    QualityModule,
    audio::write_comparison,
    fx::FxRig,
    listening::{Stems, stems},
    placement::FxBuild,
    progress::{CasePlan, Observer, Progress, Stage, case_id},
    source::{LISTENING_CONFIG, Route},
};

const RENDER_CHECK: &str = "render scene";

/// Render a repeatable A/B on the offline rig.
/// Returns the portable comparison link for the quality report.
pub fn render_configured_ab(module: &QualityModule, out: &Path) -> Result<Value, String> {
    render_comparison(module, &mut Observer::new(None))?.write(out)
}

pub(crate) struct Comparison {
    scene: Stems,
    settings: Value,
    dry: (String, Vec<f32>),
    wet: (String, Vec<f32>),
}

impl Comparison {
    pub(crate) fn new(
        scene: Stems,
        settings: Value,
        [dry_label, wet_label]: [String; 2],
        [dry, wet]: [Vec<f32>; 2],
    ) -> Self {
        Self {
            scene,
            settings,
            dry: (dry_label, dry),
            wet: (wet_label, wet),
        }
    }

    pub(crate) fn write(self, out: &Path) -> Result<Value, String> {
        write_comparison(
            out,
            &self.scene,
            &self.settings,
            (&self.dry.0, &self.dry.1),
            (&self.wet.0, &self.wet.1),
        )
    }
}

pub(crate) fn render_comparison(
    module: &QualityModule,
    progress: &mut Observer<'_>,
) -> Result<Comparison, String> {
    let preview = module.preview();
    if !(1..=127).contains(&preview.send_amount)
        || preview.params_f32.iter().any(|x| !x.is_finite())
    {
        return Err(
            "Listening settings require a wet send from 1 to 127 and finite DSP parameters.".into(),
        );
    }
    if module.is_machine() {
        return crate::machine::preview::render(module, progress);
    }
    let (device, core) = module.preview_core()?;
    let built = FxBuild::load(module.root(), device, &module.sources(device)?)?;
    let scene = stems(&preview.scene, preview.repeat)?;
    let total = scene.dry.len() / 32;
    let name = format!("{} · {}", preview.scene, device.to_uppercase());
    let (tap, labels) = match preview.route {
        Route::Send => (
            "fx-send",
            [
                format!("{name} · Dry (send 0/127)"),
                format!("{name} · Wet (send {}/127)", preview.send_amount),
            ],
        ),
        Route::Master => (
            "fx-master",
            [
                format!("{name} · Dry (mix 0%)"),
                format!("{name} · Wet (mix 100%)"),
            ],
        ),
    };
    let params = module.preview_params()?;
    let route = preview.route;
    let [dry, wet] = render_pair(progress, device, tap, total, &labels, |wet, tick| {
        let mix: f32 = if wet || route == Route::Send {
            1.0
        } else {
            0.0
        };
        let rig = FxRig::open(
            core,
            &built,
            &module.process(),
            &module.desc(),
            &params,
            mix.to_bits(),
            false,
        )?;
        if params.len() > rig.desc()[2] as usize {
            return Err(
                "Listening settings supply more parameters than the effect declares.".into(),
            );
        }
        match route {
            Route::Send => {
                render_send(rig, &scene, if wet { preview.send_amount } else { 0 }, tick)
            }
            Route::Master => render_master(rig, &scene, wet, tick),
        }
    })?;
    let mut settings = settings(
        &scene,
        device,
        &preview.scene,
        preview.repeat,
        &built.hash(),
        core.image,
    );
    settings["paramsF32"] = json!(params);
    settings["tap"] = json!(tap);
    match route {
        Route::Send => {
            settings["drySend"] = json!(0);
            settings["wetSend"] = json!(preview.send_amount);
            settings["returnGain"] = json!(1);
        }
        Route::Master => {
            settings["dryMix"] = json!(0);
            settings["wetMix"] = json!(1);
        }
    }
    Ok(Comparison::new(scene, settings, labels, [dry, wet]))
}

pub(crate) fn settings(
    scene: &Stems,
    device: &str,
    name: &str,
    repeat: u8,
    hash: &str,
    image: &str,
) -> Value {
    json!({
        "scene": name, "device": device, "beats": scene.beats,
        "tempoBpm": crate::listening::TEMPO, "stimulusSeed": crate::listening::SEED,
        "repeat": repeat, "linkedSha256": hash, "coreImage": image,
    })
}

pub(crate) fn render_pair(
    progress: &mut Observer<'_>,
    device: &str,
    tap: &str,
    total: usize,
    labels: &[String; 2],
    mut render_take: impl FnMut(bool, &mut dyn FnMut(usize)) -> Result<Vec<f32>, String>,
) -> Result<[Vec<f32>; 2], String> {
    progress.emit(|| Progress::CaseList {
        section: Stage::Listening,
        cases: labels
            .iter()
            .enumerate()
            .map(|(index, name)| CasePlan {
                id: case_id(LISTENING_CONFIG, index),
                name: name.clone(),
                device: Some(device.into()),
                tap: Some(tap.into()),
                total_blocks: Some(total),
                check_names: vec![RENDER_CHECK.into()],
            })
            .collect(),
    });
    let mut render = |index: usize| {
        let id = case_id(LISTENING_CONFIG, index);
        progress.start_case(&id);
        let mut completed = 0;
        let result = render_take(index == 1, &mut |blocks| {
            completed = blocks;
            progress.blocks(&id, completed, total);
        });
        progress.emit(|| {
            let name = &labels[index];
            let failure = result.as_ref().err();
            let mut detail = json!({
                "case": name,
                "device": device,
                "tap": tap,
                "status": if failure.is_none() { "pass" } else { "error" },
                "counts": {"blocks": completed},
                "checks": [{
                    "case": name,
                    "device": device,
                    "kind": RENDER_CHECK,
                    "ok": failure.is_none(),
                    "message": failure.map(String::as_str).unwrap_or_default(),
                    "observed": {"blocks": completed},
                    "expected": {"blocks": total},
                }],
            });
            if let Some(message) = failure {
                detail["message"] = json!(message);
            }
            Progress::CaseFinished { id, result: detail }
        });
        result
    };
    let dry = match render(0) {
        Ok(samples) => samples,
        Err(error) => {
            progress.emit(|| Progress::CaseFinished {
                id: case_id(LISTENING_CONFIG, 1),
                result: json!({
                    "case": labels[1],
                    "device": device,
                    "tap": tap,
                    "status": "skip",
                    "message": "The dry listening render failed.",
                    "checks": [],
                }),
            });
            return Err(error);
        }
    };
    Ok([dry, render(1)?])
}

fn render_master(
    mut rig: FxRig,
    scene: &Stems,
    wet: bool,
    blocks: &mut dyn FnMut(usize),
) -> Result<Vec<f32>, String> {
    let mut samples = Vec::with_capacity(scene.dry.len() * 2);
    for (index, dry) in scene.dry.chunks_exact(32).enumerate() {
        let master = stereo(dry);
        let block = rig.block(&master, None, false)?;
        if let Some(message) = block.implicit_failure {
            return Err(format!("Listening master, block {index}: {message}"));
        }
        if !wet && block.master != master {
            return Err(format!(
                "Listening master, block {index}: mix zero changed the input."
            ));
        }
        for i in 0..32 {
            samples.extend([block.master[i], block.master[i + 32]]);
        }
        blocks(index + 1);
    }
    Ok(samples)
}

fn render_send(
    mut rig: FxRig,
    scene: &Stems,
    amount: u8,
    mut blocks: impl FnMut(usize),
) -> Result<Vec<f32>, String> {
    rig.set_send_amount(amount)?;
    let mut samples = Vec::with_capacity(scene.dry.len() * 2);
    for (index, (dry, send)) in scene
        .dry
        .chunks_exact(32)
        .zip(scene.send.chunks_exact(32))
        .enumerate()
    {
        let master = stereo(dry);
        let block = rig.block(&master, Some(&stereo(send)), false)?;
        if let Some(message) = block.implicit_failure {
            return Err(format!("Listening send {amount}, block {index}: {message}"));
        }
        if block.master != master
            || block
                .ret
                .iter()
                .any(|x| !x.is_finite() || (amount == 0 && *x != 0.0))
        {
            return Err(format!(
                "Listening send {amount}, block {index}: unexpected master or return samples."
            ));
        }
        for i in 0..32 {
            samples.push(block.master[i] + block.ret[i]);
            samples.push(block.master[i + 32] + block.ret[i + 32]);
        }
        blocks(index + 1);
    }
    Ok(samples)
}

fn stereo(mono: &[f32]) -> [f32; 64] {
    let mut block = [0.0; 64];
    block[..32].copy_from_slice(mono);
    block[32..].copy_from_slice(mono);
    block
}

//! Audition a voice against a deterministic backing loop.

use std::f64::consts::TAU;

use serde_json::json;

use super::{
    MachineRig,
    placement::MachineBuild,
    sample_pool::{PLANE_L, PLANE_R, TOKEN, publish},
    spec::{Layout, MachineSpec},
};
use crate::{
    QualityModule,
    listening::{RATE, Stems, TEMPO, stems},
    preview::{Comparison, render_pair, settings},
    progress::Observer,
};

const NOTES: [u32; 4] = [48, 48, 55, 51];
const VELOCITY: u32 = 96;
const VOICE_GAIN: f32 = 0.3;
const BACKING_GAIN: f32 = 0.75;
const BLOCK: usize = 32;

pub(crate) fn render(
    module: &QualityModule,
    progress: &mut Observer<'_>,
) -> Result<Comparison, String> {
    let (device, core) = module.preview_core()?;
    let spec = MachineSpec::load(module.root(), module.dir(), module.id(), device)?
        .ok_or_else(|| format!("{} has no render entry for {device}.", module.id()))?;
    let built = MachineBuild::load(module.root(), &spec)?;
    let preview = module.preview();
    let scene = stems(&preview.scene, preview.repeat)?;
    let total = scene.dry.len() / BLOCK;
    let name = format!("{} · {}", preview.scene, device.to_uppercase());
    let labels = [format!("{name} · Backing"), format!("{name} · With voice")];
    let rendered = render_pair(progress, device, "voice", total, &labels, |wet, tick| {
        if wet {
            let mut rig = MachineRig::open(core, &spec, &built, 0, None)?;
            seed_sample_pool(&mut rig, &spec, &built)?;
            render_voice(rig, spec.layout, &scene, tick)
        } else {
            let samples = scene
                .dry
                .iter()
                .flat_map(|&v| [v * BACKING_GAIN; 2])
                .collect();
            tick(total);
            Ok(samples)
        }
    })?;
    let mut settings = settings(
        &scene,
        device,
        &preview.scene,
        preview.repeat,
        built.hash(),
        core.image,
    );
    settings["tap"] = json!("voice");
    settings["notes"] = json!(NOTES);
    settings["velocity"] = json!(VELOCITY);
    settings["voiceGain"] = json!(VOICE_GAIN);
    settings["backingGain"] = json!(BACKING_GAIN);
    settings["params"] = json!(
        spec.params
            .iter()
            .map(|p| (&p.id, p.default))
            .collect::<std::collections::BTreeMap<_, _>>()
    );
    if spec.sample_records.is_some() {
        settings["sample"] = json!("synthetic percussion, slot 0");
    }
    Ok(Comparison::new(scene, settings, labels, rendered))
}

fn render_voice(
    mut rig: MachineRig<'_>,
    layout: Layout,
    scene: &Stems,
    tick: &mut dyn FnMut(usize),
) -> Result<Vec<f32>, String> {
    let blocks_per_beat = f64::from(60 * RATE) / f64::from(TEMPO) / BLOCK as f64;
    let beat_block = |beat| (blocks_per_beat * f64::from(beat)).round() as usize;
    let mut beat = 0;
    let mut release = beat_block(1) / 2;
    let mut samples = Vec::with_capacity(scene.dry.len() * 2);
    for (index, backing) in scene.dry.chunks_exact(BLOCK).enumerate() {
        if index == beat_block(beat) {
            rig.set_note(f64::from(NOTES[beat as usize % NOTES.len()]), VELOCITY);
            rig.trigger();
            release = (beat_block(beat) + beat_block(beat + 1)) / 2;
            beat += 1;
        }
        if index == release {
            rig.release();
        }
        let block = rig.block(false, &[])?;
        if let Some(message) = block.implicit_failure {
            return Err(format!("Listening voice block {index}: {message}"));
        }
        let right = match layout {
            Layout::Track => rig.odd_block()?,
            Layout::Slot => block.samples,
        };
        if right.iter().any(|sample| !sample.is_finite()) {
            return Err(format!(
                "Listening voice block {index}: the right channel is incomplete or non-finite."
            ));
        }
        for (&base, (&left, &right)) in backing.iter().zip(block.samples.iter().zip(&right)) {
            let base = base * BACKING_GAIN;
            samples.extend([base + VOICE_GAIN * left, base + VOICE_GAIN * right]);
        }
        tick(index + 1);
    }
    Ok(samples)
}

fn seed_sample_pool(
    rig: &mut MachineRig<'_>,
    spec: &MachineSpec,
    built: &MachineBuild,
) -> Result<(), String> {
    let Some(symbol) = &spec.sample_records else {
        return Ok(());
    };
    let base = *built
        .data
        .get(symbol)
        .ok_or_else(|| format!("No sample-pool data symbol {symbol}."))?
        / 4;
    let sample = (0..9600)
        .map(|i| {
            let t = f64::from(i) / f64::from(RATE);
            let phase = 145.0 * t + 2.0 * (1.0 - (-t / 0.012).exp());
            let amplitude = 0.65 * (t / 0.001).min(1.0) * (-t / 0.045).exp();
            ((TAU * phase).sin() * amplitude * f64::from(i16::MAX)).round() as i16 as u16
        })
        .collect::<Vec<_>>();
    publish(
        rig, base, 0, RATE, 1, TOKEN, &sample, &sample, PLANE_L, PLANE_R,
    );
    Ok(())
}

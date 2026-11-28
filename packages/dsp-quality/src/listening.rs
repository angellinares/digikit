//! Deterministic inputs for the send rig's listening scenes.
use std::f64::consts::TAU;

use crate::py_random::PyRandom;
use sha2::{Digest, Sha256};

pub(crate) const RATE: u32 = 48_000;
pub(crate) const TEMPO: u32 = 132;
pub(crate) const SEED: u32 = 0x18f12;
const BEAT: f64 = (60.0 * RATE as f64) / TEMPO as f64;

pub(crate) struct Stems {
    pub(crate) dry: Vec<f32>,
    pub(crate) send: Vec<f32>,
    pub(crate) beats: usize,
}

impl Stems {
    pub(crate) fn input_sha256(&self) -> String {
        let mut hash = Sha256::new();
        for sample in self.dry.iter().chain(&self.send) {
            hash.update(sample.to_le_bytes());
        }
        format!("{:x}", hash.finalize())
    }
}

pub(crate) fn stems(scene: &str, repeat: u8) -> Result<Stems, String> {
    let (beats, percussion) = match scene {
        "send/percussion" => (8, true),
        "send/texture" => (16, false),
        _ => return Err(format!("Unknown listening scene {scene:?}.")),
    };
    if !(1..=8).contains(&repeat) {
        return Err("Scene repeat must be an integer from 1 to 8.".into());
    }
    let frames = ((BEAT * beats as f64) / 32.0).ceil() as usize * 32;
    let mut backing = vec![0.0; frames];
    let mut send = vec![0.0; frames];
    let mut rng = PyRandom::new(u64::from(SEED));
    for n in 0..beats {
        let at_beat = n as f64;
        add(&mut backing, at_beat, 0.25, |t| {
            0.32 * (TAU * (49.0 * t + 1.65 * (1.0 - (-t / 0.022).exp()))).sin()
                * (-t / 0.064).exp()
                * attack(t, 0.001)
                * tail(t, 0.25)
        });
        let bass_hz = if n % 8 < 6 { 55.0 } else { 49.0 };
        add(&mut backing, at_beat + 0.47, 0.18, |t| {
            0.14 * ((TAU * bass_hz * t).sin() + 0.2 * (TAU * bass_hz * 2.0 * t).sin())
                * attack(t, 0.005)
                * (-t / 0.09).exp()
                * tail(t, 0.18)
        });
        if percussion {
            let accent = if n % 2 == 0 { 0.055 } else { 0.09 };
            hat(&mut send, at_beat + 0.5, 0.09, 0.22, &mut rng);
            hat(&mut send, at_beat + 0.75, 0.055, accent, &mut rng);
        } else if n % 2 == 0 {
            let base = if n % 8 < 4 { 220.0 } else { 196.0 };
            add(&mut send, at_beat + 0.25, 0.77, |t| {
                0.13 * attack(t, 0.022)
                    * tail(t, 0.77)
                    * (-t / 0.48).exp()
                    * ((TAU * base * t).sin()
                        + 0.42 * (TAU * base * 1.5 * t).sin()
                        + 0.3 * (TAU * base * 2.0 * t).sin()
                        + 0.15 * (TAU * base * 4.0 * t).sin())
            });
        }
    }
    for (dry, sent) in backing.iter_mut().zip(&send) {
        *dry += *sent;
    }
    let repeat = usize::from(repeat);
    if repeat > 1 {
        backing = backing.repeat(repeat);
        send = send.repeat(repeat);
    }
    Ok(Stems {
        dry: backing,
        send,
        beats: beats * repeat,
    })
}

fn add(target: &mut [f32], beat: f64, seconds: f64, mut sample: impl FnMut(f64) -> f64) {
    let at = (beat * BEAT).round() as usize;
    let count = ((seconds * f64::from(RATE)).round() as usize).min(target.len() - at);
    for (i, value) in target[at..at + count].iter_mut().enumerate() {
        // The TS generator rounds once when the sum is assigned to its Float32Array.
        *value = (f64::from(*value) + sample(i as f64 / f64::from(RATE))) as f32;
    }
}

fn attack(t: f64, seconds: f64) -> f64 {
    (t / seconds).min(1.0)
}

fn tail(t: f64, end: f64) -> f64 {
    ((end - t).max(0.0) / 0.01).min(1.0)
}

fn hat(target: &mut [f32], beat: f64, seconds: f64, level: f64, rng: &mut PyRandom) {
    let mut previous = 0.0;
    add(target, beat, seconds, |t| {
        let noise = -1.0 + 2.0 * rng.random();
        let high = noise - previous;
        previous = noise;
        level * high * attack(t, 0.001) * (-t / 0.019).exp()
    });
}

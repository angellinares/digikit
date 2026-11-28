//! PCM planes and records published through the sample pool's rig setup.

use super::MachineRig;
use serde::Deserialize;
use std::{fs, path::Path};

pub(super) const PLANE_L: u32 = 0x200f0000 / 4;
pub(super) const PLANE_R: u32 = 0x200f8000 / 4;
pub(super) const TOKEN: u32 = 7;

#[allow(clippy::too_many_arguments)]
pub(super) fn publish(
    rig: &mut MachineRig<'_>,
    records_word: u32,
    index: u32,
    rate: u32,
    channels: u32,
    token: u32,
    left: &[u16],
    right: &[u16],
    plane_l: u32,
    plane_r: u32,
) {
    for (samples, plane) in [(left, plane_l), (right, plane_r)] {
        for (i, pair) in samples.chunks(2).enumerate() {
            let low = u32::from(pair[0]);
            let high = u32::from(pair.get(1).copied().unwrap_or(0));
            rig.poke(plane + i as u32, low | (high << 16));
        }
    }
    let rec = records_word + 8 * index;
    let base_r = if channels == 1 { plane_l } else { plane_r };
    let record = [
        0,
        token,
        left.len() as u32,
        rate,
        channels,
        1,
        plane_l,
        base_r,
    ];
    for (i, word) in record.into_iter().enumerate() {
        rig.poke(rec + i as u32, word);
    }
    rig.poke(rec, 1); // ready last
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pool {
    pub(super) index: u32,
    frames: usize,
    rate: u32,
    channels: u32,
    token: Option<u32>,
    planes: String,
    plane_l: Option<u32>,
    plane_r: Option<u32>,
}

impl Pool {
    pub(super) fn setup(
        &self,
        rig: &mut MachineRig<'_>,
        dir: &Path,
        records: u32,
    ) -> Result<(), String> {
        let path = dir.join(&self.planes);
        let bytes = fs::read(&path).map_err(|err| format!("{}: {err}", path.display()))?;
        let pcm: Vec<_> = bytes
            .chunks_exact(2)
            .map(|word| u16::from_le_bytes([word[0], word[1]]))
            .collect();
        let left = pcm
            .get(..self.frames)
            .ok_or_else(|| format!("{} has too few PCM frames", path.display()))?;
        let right = if self.channels == 1 {
            left
        } else {
            let right = pcm.get(self.frames..).unwrap_or_default();
            right
                .get(..self.frames)
                .ok_or_else(|| format!("{} has too few right PCM frames", path.display()))?
        };
        publish(
            rig,
            records,
            self.index,
            self.rate,
            self.channels,
            self.token.unwrap_or(TOKEN),
            left,
            right,
            self.plane_l.map_or(PLANE_L, |addr| addr / 4),
            self.plane_r.map_or(PLANE_R, |addr| addr / 4),
        );
        Ok(())
    }
}

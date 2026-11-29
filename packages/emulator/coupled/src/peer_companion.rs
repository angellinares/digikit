//! The companion of a device whose second processor is a ColdFire (`[emulator] peer = "coldfire"`, the Syntakt). The
//! peer CPU runs in lock step inside `Emulator::step_chunk`, so there is nothing to wait for: its audio, if the
//! device's MAIN mixes it (`[emulator.peer_audio]`), is collected from `Emulator::take_pcm` after each step.
use crate::{
    audio_out::{AudioOut, PcmCapture, SOURCE_RATE, pace_seconds},
    companion::{Companion, Kind, ResponderCompanion},
};
use elektron_native_boot::Emulator;
use serde_json::{Value, json};
use std::any::Any;

/// Queued audio at which free running waits. It must lie above the player's refill threshold: after an
/// underrun the player stays silent until the threshold is queued, and a controller that stopped stepping below
/// it would never produce that audio.
const PACE_SECONDS: f64 = REFILL_SECONDS + 0.1;
/// Refill threshold after an underrun (the output ring is about one second).
const REFILL_SECONDS: f64 = 0.5;

/// Stereo frames per audio frame of the peer's mixer (32 per 0.667 ms).
const FRAMES_PER_BLOCK: u64 = 32;

pub struct PeerCompanion {
    /// The device mixes the peer's voices (`Emulator::has_peer_audio`).
    audio: bool,
    /// Interleaved samples collected so far.
    samples: u64,
}

impl PeerCompanion {
    pub fn new(audio: bool) -> Self {
        Self { audio, samples: 0 }
    }
}

impl Companion for PeerCompanion {
    fn kind(&self) -> Kind {
        Kind::Peer
    }
    fn makes_audio(&self) -> bool {
        self.audio
    }
    /// Lock step: the peer has run when the ColdFire step returns.
    fn sync(&mut self) {}
    fn poll(&mut self, emulator: &mut Emulator, out: &mut AudioOut) {
        if !self.audio && !out.observes_pcm() {
            return;
        }
        let pcm = emulator.take_pcm();
        if !pcm.is_empty() {
            self.samples += pcm.len() as u64;
            out.push(&pcm);
        }
    }
    /// A stop of the peer shows as an `Emulator` error.
    fn halted(&self) -> Option<String> {
        None
    }
    fn export_state(&mut self, _: &mut Emulator) -> Result<(Vec<u8>, u64), String> {
        Err("peer CPU has no exported state".into())
    }
    fn report(&self, emulator: &Emulator) -> Value {
        let peer = emulator.peer_report();
        let missing = peer.as_ref().map_or(0, |p| {
            missing_blocks(
                p.frames_delivered + p.frames_merged + p.frames_dropped,
                p.blocks_captured,
            )
        });
        let mut report = json!({
            "schema_version": 1, "peer": "coldfire", "sample_rate": SOURCE_RATE,
            "frames": self.samples / 2 / FRAMES_PER_BLOCK, "missing_blocks": missing, "halted": null,
            "dsp_tiers": null, "dsp_core": null,
        });
        if let Some(p) = peer {
            report["continuity"] = json!({
                "frames_due": p.frames_due, "frames_delivered": p.frames_delivered,
                "frames_merged": p.frames_merged, "frames_dropped": p.frames_dropped,
                "doorbell_edges": p.doorbell_edges, "edges_skipped": p.edges_skipped,
                "blocks_failed": p.blocks_failed, "blocks_captured": p.blocks_captured,
            });
        }
        report
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// Blocks lost: the frames whose deadline settled (delivered, merged or dropped) that no block was captured for. The frame that
/// still waits for MAIN is counted in `frames_due` but is no loss.
fn missing_blocks(settled_frames: u64, blocks_captured: u64) -> u64 {
    settled_frames.saturating_sub(blocks_captured)
}

/// The companion of `emulator`'s second ColdFire and the output it needs, or `None` when the device has none.
/// With `audio`, a peer CPU that mixes the device's voices gets an output; `playback` (`AudioOptions::playback`, the
/// setting that governs the SHARC player too) opens the live player on it. Without `audio` the peer runs without audio
/// and the output is silent.
pub(crate) fn for_emulator(
    emulator: &Emulator,
    audio: bool,
    playback: bool,
) -> Option<(Box<dyn Companion>, AudioOut)> {
    if emulator.has_peer_cpu() {
        let audio = audio && emulator.has_peer_audio();
        let out = if audio {
            audio_out_for_peer(playback)
        } else {
            crate::silent_out()
        };
        Some((Box::new(PeerCompanion::new(audio)), out))
    } else if emulator.has_peer_responder() {
        Some((Box::new(ResponderCompanion), crate::silent_out()))
    } else {
        None
    }
}

/// The output of a peer CPU's audio: a live player that rebuffers after an underrun, when `playback` asks for it.
fn audio_out_for_peer(playback: bool) -> AudioOut {
    audio_out_with(playback, open_player, PcmCapture::from_env)
}

pub(crate) fn audio_out_with(
    playback: bool,
    open: impl FnOnce() -> Result<Box<dyn crate::audio_out::PcmSink>, String>,
    capture: impl FnOnce() -> Option<PcmCapture>,
) -> AudioOut {
    AudioOut::new(playback, pace_seconds(PACE_SECONDS), open, capture)
}

#[cfg(feature = "play")]
fn open_player() -> Result<Box<dyn crate::audio_out::PcmSink>, String> {
    use elektron_native_boot::pcm_play::{Mode, PcmPlayer, Recovery};
    PcmPlayer::spawn_with_recovery(Mode::Live, Recovery::Rebuffer(REFILL_SECONDS))
        .map(|p| Box::new(p) as Box<dyn crate::audio_out::PcmSink>)
}

#[cfg(not(feature = "play"))]
fn open_player() -> Result<Box<dyn crate::audio_out::PcmSink>, String> {
    Err("built without the play feature".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pace_target_is_above_the_refill_threshold() {
        assert!(pace_seconds(PACE_SECONDS) > REFILL_SECONDS);
    }

    #[test]
    fn a_pending_frame_is_no_missing_block() {
        // five deadlines passed, one frame still waits for MAIN, the four delivered ones were all captured
        let (due, pending, captured) = (5u64, 1u64, 4u64);
        assert_eq!(missing_blocks(due - pending, captured), 0);
        assert_eq!(
            missing_blocks(due - pending + 2, captured),
            2,
            "a merged and a dropped frame"
        );
    }

    #[test]
    fn audio_depends_on_the_device_not_on_the_kind() {
        assert!(PeerCompanion::new(true).makes_audio());
        assert!(!PeerCompanion::new(false).makes_audio());
        assert_eq!(PeerCompanion::new(false).kind(), Kind::Peer);
        assert!(Kind::Peer.makes_audio() && !Kind::Responder.makes_audio());
        assert!(!ResponderCompanion.makes_audio());
    }
}

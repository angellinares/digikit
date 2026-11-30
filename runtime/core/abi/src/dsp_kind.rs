//! `DspKind`: the `[capabilities] dsp` word of a device file. It lives outside `platform.rs` (a service ABI file) so that adding a kind does not change the
//! service ABI; `DeviceProfile::has_dsp` stays the SHARC bit.

/// `[capabilities] dsp`: which backend renders the device's audio.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DspKind {
    /// No DSP and no peer renderer.
    None,
    /// A SHARC+ DSP the digikit link drives.
    Sharc,
    /// The secondary ColdFire CPU renders PCM (`[container] cf2`).
    Peer,
}

impl DspKind {
    /// The word of the device file's `[capabilities] dsp`.
    pub const fn word(self) -> &'static str {
        match self {
            DspKind::None => "none",
            DspKind::Sharc => "sharc",
            DspKind::Peer => "peer",
        }
    }

    /// The kind of the device with this id (`profiles::DSP_KINDS`); `None` for an unknown id.
    pub fn of(device_id: u32) -> DspKind {
        crate::profiles::DSP_KINDS
            .iter()
            .find(|(id, _)| *id == device_id)
            .map_or(DspKind::None, |(_, kind)| *kind)
    }
}

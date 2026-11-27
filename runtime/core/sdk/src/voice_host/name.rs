/// The name of the old `voice_host` info table. A host no longer publishes it (the part is in `dsp_host`); it stays only until the machines
/// service looks up `dsp_host` (`peer_renderer::voices`), then it goes.
pub const NAME: &str = "voice_host";

/// FNV-1a of [`NAME`], the key of `CoreApi::info` (the same hash as `dkneeds::keys::name_hash`).
pub const NAME_HASH: u32 = crate::info_name::fnv1a(NAME.as_bytes());

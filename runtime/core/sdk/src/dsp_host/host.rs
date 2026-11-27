use super::kind::Kind;
use super::table::{Table, MAGIC, MAJOR, MINOR};
use crate::sample_store::SampleStore;
use crate::voice_host::VoiceHost;
use crate::{E_CONTRACT, E_FORMAT, E_MISSING};
use core::ffi::c_void;

/// A checked DspHost v1 table. Its parts are read on demand, each by its own checked reader.
#[derive(Clone, Copy)]
pub struct DspHost {
    kind: Kind,
    voices: *const c_void,
    samples: *const c_void,
}

impl DspHost {
    /// Checks the table the image info table gave for `dsp_host`.
    ///
    /// Errors: `E_MISSING` for a null pointer, `E_FORMAT` for a bad magic (a host that is not ready has magic 0) or a size that does
    /// not cover the fields, `E_CONTRACT` for another major or a minor below the one this crate knows.
    ///
    /// # Safety
    /// A non-null `table` must point to at least three readable words (magic, major and minor, size) and, when its
    /// size field says so, to that many bytes. The table and the part tables it points to must stay valid for as long as
    /// the result and the parts taken from it are used.
    pub unsafe fn from_info(table: *const u8) -> Result<Self, i32> {
        if table.is_null() {
            return Err(E_MISSING);
        }
        // Only the three header words are read before the size is checked.
        let head = table.cast::<u32>();
        if head.read() != MAGIC {
            return Err(E_FORMAT);
        }
        let (major, minor) = (
            table.add(4).cast::<u16>().read(),
            table.add(6).cast::<u16>().read(),
        );
        if major != MAJOR || minor < MINOR {
            return Err(E_CONTRACT);
        }
        if (head.add(2).read() as usize) < core::mem::size_of::<Table>() {
            return Err(E_FORMAT);
        }
        let t = table.cast::<Table>().read();
        Ok(Self {
            kind: Kind::from_word(t.kind),
            voices: t.voices,
            samples: t.samples,
        })
    }

    /// For logs and HEALTH. Never branch on it: behaviour follows which parts exist.
    pub fn kind(&self) -> Kind {
        self.kind
    }

    /// The machine voice part. `None` when the host offers none or the part fails its own checks.
    pub fn voices(&self) -> Option<VoiceHost> {
        // SAFETY: `from_info` made the caller promise that the part tables stay valid.
        unsafe { VoiceHost::from_info(self.voices.cast()) }.ok()
    }

    /// The sample store part. `None` when the host offers none or the part fails its own checks.
    pub fn samples(&self) -> Option<SampleStore> {
        // SAFETY: as in `voices`.
        unsafe { SampleStore::from_info(self.samples.cast()) }.ok()
    }
}

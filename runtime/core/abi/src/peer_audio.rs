//! MAIN's UI-task calls to an image's peer audio transport. Only this interface
//! knows the adapter table layout. Callers own files, jobs and module lifetime.

use crate::core_api::CoreApi;
use dkrt_sdk::{E_FORMAT, E_LOST};

const NAME: &[u8] = b"peer_audio_info";
const MAGIC: u32 = 0x444b_5054;
const VERSION: u32 = 3;

#[repr(C)]
struct Request {
    command: u32,
    bank: u32,
    generation: u32,
    offset: u32,
    count: u32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(C)]
pub struct Snapshot {
    published: u32,
    playing: u32,
    sample_generation: u32,
    selected_track: u32,
    renderer_generation: u32,
    sequence: u32,
}

impl Snapshot {
    /// The zero-based bank that can accept a new sample, if one is free.
    pub fn spare_bank(&self) -> Option<u32> {
        (1..=2)
            .find(|bank| *bank != self.published && *bank != self.playing)
            .map(|bank| bank - 1)
    }

    pub fn sample_generation(&self) -> u32 {
        self.sample_generation
    }

    /// One-based track, with zero meaning stock dispatch.
    pub fn selected_track(&self) -> u32 {
        self.selected_track
    }

    /// The next generation follows the mailbox sequence, which survives a
    /// card provider stopping and starting.
    pub fn next_renderer_generation(&self) -> Option<u32> {
        self.sequence.max(self.renderer_generation).checked_add(1)
    }

    pub fn renderer_generation(&self) -> u32 {
        self.renderer_generation
    }
}

type Submit = unsafe extern "C" fn(*const Request, *const u8, u32, *mut u32) -> i32;
type Poll = unsafe extern "C" fn(u32) -> i32;
type Read = unsafe extern "C" fn(*mut Snapshot) -> i32;
type Abandon = unsafe extern "C" fn(u32);

#[repr(C)]
struct Info {
    magic: u32,
    version: u32,
    bank_frames: u32,
    chunk_words: u32,
    renderer_bytes: u32,
    tracks: u32,
    submit: Option<Submit>,
    poll: Option<Poll>,
    snapshot: Option<Read>,
    abandon: Option<Abandon>,
}

#[derive(Clone, Copy)]
pub struct PeerAudio {
    bank_frames: u32,
    chunk_words: u32,
    renderer_bytes: u32,
    tracks: u32,
    submit: Submit,
    poll: Poll,
    snapshot: Read,
    abandon: Abandon,
}

/// Claim on one in-flight command. Dropping it discards the reply, not the
/// command. The transport keeps the mailbox intact until the peer replies.
#[must_use]
#[derive(Debug)]
pub struct Ticket {
    id: u32,
    poll: Poll,
    abandon: Abandon,
}

impl Ticket {
    pub fn poll(&self) -> Reply {
        match unsafe { (self.poll)(self.id) } {
            1 => Reply::Pending,
            0 => Reply::Acknowledged,
            error => Reply::Refused(error),
        }
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        unsafe { (self.abandon)(self.id) }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Reply {
    Pending,
    Acknowledged,
    Refused(i32),
}

impl PeerAudio {
    /// This transport is available only if the image includes the matching table.
    ///
    /// # Safety
    /// The core must supply a valid image info table for the lifetime of the
    /// returned transport. The transport can be used only on the MAIN UI task.
    pub unsafe fn from_info<C: CoreApi>(core: &C) -> Option<Self> {
        let table = core.info(dkneeds::keys::name_hash_bytes(NAME));
        if table.is_null() || cfg!(not(target_pointer_width = "32")) {
            return None;
        }
        if table.read() != MAGIC || table.add(1).read() != VERSION {
            return None;
        }
        let info = &*table.cast::<Info>();
        if info.bank_frames == 0
            || info.chunk_words == 0
            || info.chunk_words > u32::MAX / 2
            || info.renderer_bytes == 0
            || info.tracks == 0
        {
            return None;
        }
        Some(Self {
            bank_frames: info.bank_frames,
            chunk_words: info.chunk_words,
            renderer_bytes: info.renderer_bytes,
            tracks: info.tracks,
            submit: info.submit?,
            poll: info.poll?,
            snapshot: info.snapshot?,
            abandon: info.abandon?,
        })
    }

    pub fn bank_frames(&self) -> u32 {
        self.bank_frames
    }

    pub fn chunk_bytes(&self) -> usize {
        self.chunk_words as usize * 2
    }

    pub fn renderer_bytes(&self) -> usize {
        self.renderer_bytes as usize
    }

    pub fn tracks(&self) -> u32 {
        self.tracks
    }

    pub fn snapshot(&self) -> Result<Snapshot, i32> {
        let mut state = Snapshot::default();
        match unsafe { (self.snapshot)(&mut state) } {
            0 => Ok(state),
            error => Err(error),
        }
    }

    pub fn write_sample(
        &self,
        bank: u32,
        generation: u32,
        first_frame: u32,
        bytes: &[u8],
    ) -> Result<Ticket, i32> {
        self.write(1, bank, generation, first_frame, bytes)
    }

    pub fn publish_sample(&self, bank: u32, generation: u32, frames: u32) -> Result<Ticket, i32> {
        self.send(2, bank, generation, 0, frames, &[])
    }

    /// Block new notes while an existing voice keeps its bank.
    pub fn suspend_notes(&self) -> Result<Ticket, i32> {
        self.send(9, 0, 0, 0, 0, &[])
    }

    pub fn clear_sample(&self, generation: u32) -> Result<Ticket, i32> {
        self.send(8, 0, generation, 0, 0, &[])
    }

    /// Select a digital track for the acknowledged renderer generation. Zero releases it.
    pub fn select_track(&self, generation: u32, track: u32) -> Result<Ticket, i32> {
        if generation == 0 || track > self.tracks {
            return Err(E_FORMAT);
        }
        self.send(4, 0, generation, 0, track, &[])
    }

    pub fn write_renderer(
        &self,
        generation: u32,
        offset_bytes: u32,
        bytes: &[u8],
    ) -> Result<Ticket, i32> {
        if offset_bytes % 2 != 0 {
            return Err(E_FORMAT);
        }
        self.write(5, 0, generation, offset_bytes / 2, bytes)
    }

    pub fn activate_renderer(&self, generation: u32, abi: u32, bytes: u32) -> Result<Ticket, i32> {
        if bytes % 2 != 0 {
            return Err(E_FORMAT);
        }
        self.send(6, 0, generation, abi, bytes / 2, &[])
    }

    pub fn retire_renderer(&self, generation: u32) -> Result<Ticket, i32> {
        self.send(7, 0, generation, 0, 0, &[])
    }

    fn write(
        &self,
        command: u32,
        bank: u32,
        generation: u32,
        offset: u32,
        bytes: &[u8],
    ) -> Result<Ticket, i32> {
        if bytes.is_empty() || bytes.len() % 2 != 0 || bytes.len() > self.chunk_bytes() {
            return Err(E_FORMAT);
        }
        self.send(
            command,
            bank,
            generation,
            offset,
            (bytes.len() / 2) as u32,
            bytes,
        )
    }

    fn send(
        &self,
        command: u32,
        bank: u32,
        generation: u32,
        offset: u32,
        count: u32,
        data: &[u8],
    ) -> Result<Ticket, i32> {
        let request = Request {
            command,
            bank,
            generation,
            offset,
            count,
        };
        let mut ticket = 0;
        match unsafe { (self.submit)(&request, data.as_ptr(), data.len() as u32, &mut ticket) } {
            0 if ticket != 0 => Ok(Ticket {
                id: ticket,
                poll: self.poll,
                abandon: self.abandon,
            }),
            0 => Err(E_LOST),
            error => Err(error),
        }
    }
}

const _: () = assert!(core::mem::size_of::<Request>() == 20);
const _: () = assert!(core::mem::size_of::<Snapshot>() == 24);
#[cfg(target_pointer_width = "32")]
const _: () = assert!(core::mem::size_of::<Info>() == 40);

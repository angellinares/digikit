//! Publish a leased native file as mono PCM to a spare peer bank. The previously
//! published bank stays active until the receiver acknowledges the new one.

use super::overview::Overview;
use core::ffi::CStr;
use dkrt_abi::peer_audio::{PeerAudio, Reply, Ticket};
use dkrt_abi::store_reader::{Lease, Sector, StoreReader};
use dkrt_sdk::sample::{native_header, HEADER_BYTES, RATE};
use dkrt_sdk::sample_tracks::Info;
use dkrt_sdk::{E_BUSY, E_FORMAT, E_TOO_BIG};

pub(super) struct Publication {
    file: Lease,
    frames: u32,
    channels: u32,
    cursor: u32,
    sector: u32,
    bank: u32,
    generation: u32,
    ticket: Option<Ticket>,
    committed: bool,
    fenced: bool,
}

impl Publication {
    pub(super) fn start(
        peer: &PeerAudio,
        reader: &StoreReader,
        path: &CStr,
        buffer: &mut Sector,
        last_generation: u32,
    ) -> Result<Self, i32> {
        let snapshot = peer.snapshot()?;
        let bank = snapshot.spare_bank().ok_or(E_BUSY)?;
        let generation = last_generation
            .max(snapshot.sample_generation())
            .wrapping_add(1)
            .max(1);
        let file = reader.lease(path)?;
        file.read(0, buffer)?;
        let (frames, channels) = native_header(buffer.bytes(), file.size())?;
        if channels != 1 && channels != 2 {
            return Err(E_FORMAT);
        }
        if frames > peer.bank_frames() {
            return Err(E_TOO_BIG);
        }
        Ok(Self {
            file,
            frames,
            channels,
            cursor: 0,
            sector: 0,
            bank,
            generation,
            ticket: None,
            committed: false,
            fenced: false,
        })
    }

    pub(super) fn generation(&self) -> u32 {
        self.generation
    }

    pub(super) fn frames(&self) -> u32 {
        self.frames
    }

    /// Collect an earlier submission before processing another request. A
    /// superseded load may be dropped as soon as it has no outstanding ticket.
    pub(super) fn acknowledged(&mut self) -> Result<bool, i32> {
        let Some(ticket) = &self.ticket else {
            return Ok(true);
        };
        match ticket.poll() {
            Reply::Pending => Ok(false),
            Reply::Acknowledged => {
                self.ticket = None;
                Ok(true)
            }
            Reply::Refused(error) => {
                self.ticket = None;
                Err(error)
            }
        }
    }

    /// Send one chunk or the final commit. Call only after collecting the
    /// previous reply. The sector buffer stays with this publication.
    pub(super) fn step(
        &mut self,
        peer: &PeerAudio,
        buffer: &mut Sector,
        overview: &mut Overview,
    ) -> Result<Option<Info>, i32> {
        if self.committed {
            return Ok(Some(Info {
                frames: self.frames,
                rate: RATE,
                channels: 1,
                token: self.generation,
            }));
        }
        // File and capacity preflight succeeded. Match the standard pool:
        // stop new notes from this slot while a valid replacement is loading.
        if !self.fenced {
            self.ticket = Some(peer.suspend_notes()?);
            self.fenced = true;
            return Ok(None);
        }
        if self.cursor == self.frames {
            self.ticket = Some(peer.publish_sample(self.bank, self.generation, self.frames)?);
            self.committed = true;
            return Ok(None);
        }

        let stride = 2 * self.channels as usize;
        let position = HEADER_BYTES + stride * self.cursor as usize;
        let sector = (position / buffer.bytes().len()) as u32;
        let offset = position % buffer.bytes().len();
        if sector != self.sector {
            self.file.read(sector, buffer)?;
            self.sector = sector;
        }
        let frames = ((self.frames - self.cursor) as usize)
            .min(peer.chunk_bytes() / 2)
            .min((buffer.bytes().len() - offset) / stride);
        let data = &buffer.bytes()[offset..offset + frames * stride];
        // Mono is byte-for-byte. Fold stereo in widened arithmetic and keep
        // the leased bytes intact, including when submission must be retried.
        let mut mono = [0; 256];
        let data = if self.channels == 2 {
            fold_stereo(data, &mut mono[..frames * 2]);
            &mono[..frames * 2]
        } else {
            data
        };
        self.ticket = Some(peer.write_sample(self.bank, self.generation, self.cursor, data)?);
        overview.feed(self.cursor, data);
        self.cursor += frames as u32;
        Ok(None)
    }
}

fn fold_stereo(stereo: &[u8], mono: &mut [u8]) {
    for (frame, out) in stereo.chunks_exact(4).zip(mono.chunks_exact_mut(2)) {
        let l = i16::from_be_bytes([frame[0], frame[1]]) as i32;
        let r = i16::from_be_bytes([frame[2], frame[3]]) as i32;
        out.copy_from_slice(&(((l + r) / 2) as i16).to_be_bytes());
    }
}

#[cfg(test)]
mod tests;

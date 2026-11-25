//! One owner's publication to the peer's executable slots. The adapter owns
//! the memory and mailbox. This object owns the upload bytes and reply ticket.
use dkneeds::peer_renderer::{valid_code_len, ABI, MAX_CODE_BYTES};
use dkrt_abi::peer_audio::{PeerAudio, Reply, Ticket};
use dkrt_abi::provider::{ConsumerId, Status};
use dkrt_sdk::{E_BUSY, E_DSP_FORMAT, E_NOT_FOUND, E_RANGE};

mod lane;
use lane::Lane;

pub(crate) trait Transport {
    type Ticket;

    fn capacity(&self) -> usize;
    fn chunk_bytes(&self) -> usize;
    fn tracks(&self) -> u32;
    fn select(&mut self, generation: u32, track: u32) -> Result<Self::Ticket, Status>;
    fn next_generation(&self) -> Result<u32, Status>;
    fn active_generation(&self) -> Result<u32, Status>;
    fn write(&mut self, generation: u32, offset: u32, bytes: &[u8])
        -> Result<Self::Ticket, Status>;
    fn install(&mut self, generation: u32, bytes: u32) -> Result<Self::Ticket, Status>;
    fn remove(&mut self, generation: u32) -> Result<Self::Ticket, Status>;
    fn poll(&mut self, ticket: &Self::Ticket) -> Reply;
}

impl Transport for PeerAudio {
    type Ticket = Ticket;

    fn capacity(&self) -> usize {
        self.renderer_bytes()
    }
    fn chunk_bytes(&self) -> usize {
        PeerAudio::chunk_bytes(self)
    }
    fn tracks(&self) -> u32 {
        PeerAudio::tracks(self)
    }
    fn select(&mut self, generation: u32, track: u32) -> Result<Ticket, Status> {
        self.select_track(generation, track)
    }
    fn next_generation(&self) -> Result<u32, Status> {
        self.snapshot()?.next_renderer_generation().ok_or(E_RANGE)
    }
    fn active_generation(&self) -> Result<u32, Status> {
        Ok(self.snapshot()?.renderer_generation())
    }
    fn write(&mut self, generation: u32, offset: u32, bytes: &[u8]) -> Result<Ticket, Status> {
        self.write_renderer(generation, offset, bytes)
    }
    fn install(&mut self, generation: u32, bytes: u32) -> Result<Ticket, Status> {
        self.activate_renderer(generation, ABI, bytes)
    }
    fn remove(&mut self, generation: u32) -> Result<Ticket, Status> {
        self.retire_renderer(generation)
    }
    fn poll(&mut self, ticket: &Ticket) -> Reply {
        ticket.poll()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Staged,
    Writing,
    Activating,
    Active,
    Retiring,
    Failed(Status),
}

struct Publication<T> {
    owner: ConsumerId,
    key: u32,
    generation: u32,
    phase: Phase,
    ticket: Option<T>,
    code: [u8; MAX_CODE_BYTES],
    len: usize,
    cursor: usize,
    lane: Lane<T>,
}

pub(crate) struct Renderer<T: Transport = PeerAudio> {
    peer: T,
    publication: Option<Publication<T::Ticket>>,
}

impl<T: Transport> Renderer<T> {
    pub(crate) fn new(peer: T) -> Self {
        Self {
            peer,
            publication: None,
        }
    }

    pub(crate) fn check(&self, len: usize) -> Result<(), Status> {
        if valid_code_len(len) && len <= self.peer.capacity() {
            Ok(())
        } else {
            Err(E_DSP_FORMAT)
        }
    }

    pub(crate) fn stage(
        &mut self,
        owner: ConsumerId,
        key: u32,
        bytes: &[u8],
    ) -> Result<(), Status> {
        if self.publication.is_some() {
            return Err(E_BUSY);
        }
        self.check(bytes.len())?;
        let mut code = [0; MAX_CODE_BYTES];
        code[..bytes.len()].copy_from_slice(bytes);
        self.publication = Some(Publication {
            owner,
            key,
            generation: 0,
            phase: Phase::Staged,
            ticket: None,
            code,
            len: bytes.len(),
            cursor: 0,
            lane: Lane::new(),
        });
        Ok(())
    }

    /// A lane can only bind the identity acknowledged by the renderer peer.
    pub(crate) fn active(&self) -> Option<(ConsumerId, u32, u32)> {
        let p = self.publication.as_ref()?;
        (p.phase == Phase::Active).then_some((p.owner, p.key, p.generation))
    }

    pub(crate) fn owns_track(&self, track: u32) -> bool {
        self.publication
            .as_ref()
            .is_some_and(|p| p.phase == Phase::Active && p.lane.owns(track))
    }

    pub(crate) fn affects_track(&self, track: u32) -> bool {
        self.publication
            .as_ref()
            .is_some_and(|p| p.phase == Phase::Active && p.lane.affects(track))
    }

    pub(crate) fn select(&mut self, generation: u32, track: u32) -> Result<(), Status> {
        let p = self
            .publication
            .as_mut()
            .filter(|p| p.phase == Phase::Active && p.generation == generation)
            .ok_or(E_NOT_FOUND)?;
        p.lane.select(track, self.peer.tracks())
    }

    pub(crate) fn advance_lane(&mut self) {
        if let Some(p) = self
            .publication
            .as_mut()
            .filter(|p| p.phase == Phase::Active)
        {
            p.lane.advance(&mut self.peer, p.generation, false);
        }
    }

    pub(crate) fn activate(&mut self, owner: ConsumerId) -> Result<bool, Status> {
        let p = self
            .publication
            .as_mut()
            .filter(|p| p.owner == owner)
            .ok_or(E_NOT_FOUND)?;
        if p.phase == Phase::Retiring {
            return Err(E_BUSY);
        }
        if let Phase::Failed(error) = p.phase {
            return Err(error);
        }
        match p.drain(&mut self.peer) {
            Ok(true) => {}
            Ok(false) => return Ok(false),
            Err(error) => {
                p.phase = Phase::Failed(error);
                return Err(error);
            }
        }
        if p.phase == Phase::Activating {
            p.phase = Phase::Active;
        }
        if p.phase == Phase::Active {
            return Ok(true);
        }
        if p.phase == Phase::Staged {
            p.generation = match self.peer.next_generation() {
                Ok(generation) => generation,
                Err(E_BUSY) => return Ok(false),
                Err(error) => return Err(error),
            };
            p.phase = Phase::Writing;
        }
        let sent = if p.cursor == p.len {
            self.peer.install(p.generation, p.len as u32).map(|ticket| {
                p.phase = Phase::Activating;
                ticket
            })
        } else {
            let chunk = self.peer.chunk_bytes();
            if chunk < 2 || chunk % 2 != 0 {
                return Err(E_DSP_FORMAT);
            }
            let end = p.len.min(p.cursor.saturating_add(chunk));
            self.peer
                .write(p.generation, p.cursor as u32, &p.code[p.cursor..end])
                .map(|ticket| {
                    p.cursor = end;
                    ticket
                })
        };
        match sent {
            Ok(ticket) => p.ticket = Some(ticket),
            Err(E_BUSY) => {}
            Err(error) => return Err(error),
        }
        Ok(false)
    }

    /// A late installation reply still belongs to this publication. Wait for
    /// it, retire its generation if it became active, and only then release it.
    pub(crate) fn retire(&mut self, owner: ConsumerId) -> Result<bool, Status> {
        let Some(p) = self.publication.as_mut().filter(|p| p.owner == owner) else {
            return Ok(true);
        };
        // The acknowledgement may come after the caller abandons activation.
        // Do not make this identity available to any new lane during teardown.
        p.phase = Phase::Retiring;
        if !p.lane.advance(&mut self.peer, p.generation, true) {
            return Ok(false);
        }
        if let Ok(false) = p.drain(&mut self.peer) {
            return Ok(false);
        }
        if p.generation != 0 {
            match self.peer.active_generation() {
                Ok(generation) if generation == p.generation => {
                    match self.peer.remove(generation) {
                        Ok(ticket) => p.ticket = Some(ticket),
                        Err(E_BUSY) => {}
                        Err(error) => return Err(error),
                    }
                    return Ok(false);
                }
                Ok(_) => {}
                Err(E_BUSY) => return Ok(false),
                Err(error) => return Err(error),
            }
        }
        self.publication = None;
        Ok(true)
    }
}

impl<T> Publication<T> {
    fn drain(&mut self, peer: &mut impl Transport<Ticket = T>) -> Result<bool, Status> {
        let Some(ticket) = &self.ticket else {
            return Ok(true);
        };
        match peer.poll(ticket) {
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
}

#[cfg(test)]
mod tests;

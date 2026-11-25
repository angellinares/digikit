//! One digital lane, exposed only after the audio peer acknowledges the change.
use super::Transport;
use dkrt_abi::peer_audio::Reply;
use dkrt_sdk::{E_BUSY, E_RANGE};

pub(super) struct Lane<T> {
    selected: u32,
    change: Option<Change<T>>,
}

struct Change<T> {
    track: u32,
    ticket: Option<T>,
}

impl<T> Lane<T> {
    pub(super) const fn new() -> Self {
        Self {
            selected: 0,
            change: None,
        }
    }

    pub(super) fn owns(&self, track: u32) -> bool {
        self.selected == track
    }

    pub(super) fn affects(&self, track: u32) -> bool {
        self.selected == track
            || self
                .change
                .as_ref()
                .is_some_and(|change| change.track == track)
    }

    pub(super) fn select(&mut self, track: u32, capacity: u32) -> Result<(), i32> {
        if track > capacity {
            return Err(E_RANGE);
        }
        if self.change.is_some() {
            return Err(E_BUSY);
        }
        if self.selected != track {
            self.change = Some(Change {
                track,
                ticket: None,
            });
        }
        Ok(())
    }

    pub(super) fn advance(
        &mut self,
        peer: &mut impl Transport<Ticket = T>,
        generation: u32,
        retiring: bool,
    ) -> bool {
        let Some(change) = &mut self.change else {
            return true;
        };
        if let Some(ticket) = &change.ticket {
            match peer.poll(ticket) {
                Reply::Pending => return false,
                Reply::Acknowledged => self.selected = change.track,
                Reply::Refused(_) => {}
            }
        } else if !retiring {
            match peer.select(generation, change.track) {
                Ok(ticket) => {
                    change.ticket = Some(ticket);
                    return false;
                }
                Err(E_BUSY) => return false,
                Err(_) => {}
            }
        }
        self.change = None;
        true
    }
}

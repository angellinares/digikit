//! One digital lane: the track the voice type is bound to. Tracks here count from 1 (0 is the stock machine, as the picker
//! numbers them); the voice host counts from 0, so every `bind` call passes `track - 1`.
//! `bind` answers at once or LOADING, so a change is a target the lane keeps
//! until the host has taken it.
use super::Host;
use dkrt_sdk::voice_host::Step;
use dkrt_sdk::{E_BUSY, E_RANGE};

pub(super) struct Lane {
    selected: u32,
    change: Option<u32>,
}

impl Lane {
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
        self.selected == track || self.change == Some(track)
    }

    /// Track 0 gives the lane back to the stock machine.
    pub(super) fn select(&mut self, track: u32, capacity: u32) -> Result<(), i32> {
        if track > capacity {
            return Err(E_RANGE);
        }
        if self.change.is_some() {
            return Err(E_BUSY);
        }
        if self.selected != track {
            self.change = Some(track);
        }
        Ok(())
    }

    /// One step of the pending change. `true` when nothing is pending any more. A retiring lane drops an unsent change: the host
    /// plays the stock fallback on the tracks of a type that retires.
    pub(super) fn advance(&mut self, host: &mut impl Host, ty: u32, retiring: bool) -> bool {
        let Some(target) = self.change else {
            return true;
        };
        if retiring {
            self.change = None;
            return true;
        }
        if self.selected != 0 && self.selected != target {
            match host.bind(self.selected - 1, 0) {
                Ok(Step::Done(())) => self.selected = 0,
                Ok(Step::Loading) => return false,
                Err(_) => {
                    self.change = None;
                    return true;
                }
            }
        }
        if target != 0 {
            match host.bind(target - 1, ty) {
                Ok(Step::Done(())) => self.selected = target,
                Ok(Step::Loading) => return false,
                Err(_) => {}
            }
        }
        self.change = None;
        true
    }
}

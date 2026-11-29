//! The package loader's dispatch for provider-owned processor programs.

use super::*;
use dkneeds::peer_renderer::{self, Renderer};
use dkneeds::peer_voice::{self, Voice};
use dkrt_abi::provider::ProviderHandle;

#[derive(Clone, Copy)]
pub(super) struct Section {
    kind: u32,
    provider: u32,
    key: u32,
    offset: u32,
    bytes: u32,
}

#[derive(Clone, Copy)]
#[repr(u8)]
enum State {
    /// No job in the slot; the zero value, so the loader's table stays all-zero and in bss.
    Free,
    Staged,
    Activating(u16),
    Active,
    Draining,
    Retiring,
    Reclaiming,
    /// The consumer went down with its package; retirement is still pending at the provider; no package manager checks apply.
    Dropped,
}

#[derive(Clone, Copy)]
pub(super) struct Job {
    kind: u32,
    provider: u32,
    state: State,
}

impl Job {
    pub(super) const FREE: Job = Job { kind: 0, provider: 0, state: State::Free };
}

/// Backstop for a boot with a stalled peer or no firmware block clock.
const ACTIVATION_PASSES: u16 = 1800;

pub(crate) enum ProcessorEvent {
    Finished(usize, i32),
    Retired(usize),
}

impl Job {
    fn finish_activation_step(&mut self, result: i32, remaining: u16) -> i32 {
        let (state, result) = if result == OK {
            (State::Active, OK)
        } else if result == LOADING && remaining > 1 {
            (State::Activating(remaining - 1), LOADING)
        } else {
            (
                State::Retiring,
                if result == LOADING {
                    E_DSP_XFER
                } else {
                    result
                },
            )
        };
        self.state = state;
        result
    }
}

impl Section {
    unsafe fn code<'a>(self, c: &'a Checked) -> &'a [u8] {
        core::slice::from_raw_parts(c.f.add(self.offset as usize), self.bytes as usize)
    }
}

fn provider(table: ServiceTable, kind: u32, name: u32) -> Result<ProviderHandle, i32> {
    let mut found = table.rows.iter().filter(|row| {
        (name == 0 || row.name() == name) && unsafe { row.processor_kind() == Some(kind) }
    });
    let row = *found.next().ok_or(E_NO_DSP)?;
    if found.next().is_some() {
        return Err(E_CONTRACT);
    }
    Ok(row)
}

impl<P: PackagePlatform, M: Images, R: Registry> Loader<P, M, R> {
    pub(super) unsafe fn check_processor(
        &self,
        c: &Checked,
        offset: u32,
        bytes: &[u8],
        keys: &[u8],
    ) -> Result<Section, i32> {
        if c.role != 0 {
            return Err(E_DSP_FORMAT);
        }
        // STOPGAP, with the magic check in check.rs: two kinds of peer section, told by magic. A renderer's provider gets its code, a voice's
        // provider gets the packed voice with its header (the host parses it). The payload routing by kind replaces both.
        let (kind, device, key, offset, size) = if peer_voice::has_magic(bytes) {
            let voice = Voice::parse(bytes, keys).map_err(|_| E_DSP_FORMAT)?;
            let h = voice.header();
            (peer_voice::MAGIC, h.device(), h.machine_key(), offset, voice.section().len() as u32)
        } else {
            let payload = Renderer::parse(bytes, keys).map_err(|_| E_DSP_FORMAT)?;
            let h = payload.header();
            (
                peer_renderer::MAGIC,
                h.device(),
                h.machine_key(),
                offset + peer_renderer::HEADER_BYTES as u32,
                payload.code().len() as u32,
            )
        };
        if device != self.p.device_id() {
            return Err(E_DSP_DEVICE);
        }
        let table = services();
        let row = provider(table, kind, 0)?;
        if !Keys::parse(keys)
            .map_err(|_| E_FORMAT)?
            .needs()
            .any(|n| n.hard && n.service == row.name())
        {
            return Err(E_MISSING);
        }
        let code = row.check_processor(table.core, size);
        if code != OK {
            return Err(code);
        }
        Ok(Section {
            kind,
            provider: row.name(),
            key,
            offset,
            bytes: size,
        })
    }

    fn job(&self, rec: usize) -> Option<Job> {
        self.processors.get(rec).copied().filter(|j| !matches!(j.state, State::Free))
    }

    fn job_mut(&mut self, rec: usize) -> Option<&mut Job> {
        self.processors.get_mut(rec).filter(|j| !matches!(j.state, State::Free))
    }

    pub(super) unsafe fn stage_processor(&mut self, rec: usize, c: &Checked) -> i32 {
        let Some(section) = c.processor else {
            return OK;
        };
        if self.processor_held(rec) {
            return E_BUSY;
        }
        let table = services();
        let row = match provider(table, section.kind, section.provider) {
            Ok(row) => row,
            Err(error) => return error,
        };
        let bytes = section.code(c);
        let code = row.stage_processor(table.core, rec as u8 + 1, section.key, bytes);
        if code == OK {
            self.processors[rec] = Job {
                kind: section.kind,
                provider: section.provider,
                state: State::Staged,
            };
        }
        code
    }

    pub(super) fn start_processor(&mut self, rec: usize) -> bool {
        if let Some(job) = self.job_mut(rec) {
            job.state = State::Activating(ACTIVATION_PASSES);
            self.processor_work |= 1 << rec;
            true
        } else {
            false
        }
    }

    pub(crate) unsafe fn advance_processor(
        &mut self,
        table: ServiceTable,
    ) -> Option<ProcessorEvent> {
        let mut pending = self.processor_work;
        let mut retired = None;
        while pending != 0 {
            let rec = pending.trailing_zeros() as usize;
            let bit = 1 << rec;
            pending &= !bit;
            let Some(job) = self.job(rec) else {
                self.processor_work &= !bit;
                continue;
            };
            if let State::Activating(remaining) = job.state {
                let result = match provider(table, job.kind, job.provider) {
                    Ok(row) => row.activate_processor(table.core, rec as u8 + 1),
                    Err(error) => error,
                };
                let mut job = job;
                let result = job.finish_activation_step(result, remaining);
                self.processors[rec] = job;
                if result == OK {
                    self.processor_work &= !bit;
                }
                if result != LOADING {
                    return Some(ProcessorEvent::Finished(rec, result));
                }
            } else if matches!(job.state, State::Dropped) {
                // OK reclaims the job inside `retire_processor`; otherwise it stays for a later pass
                self.retire_processor(rec);
                continue;
            } else if matches!(job.state, State::Retiring) && self.retire_processor(rec) == OK {
                self.processor_work |= bit;
                self.processors[rec] = Job {
                    state: State::Reclaiming,
                    ..job
                };
            }
            if self.job(rec).is_some_and(|j| matches!(j.state, State::Reclaiming)) {
                // Leave the job in place until the package manager can reclaim the consumer.
                retired.get_or_insert(ProcessorEvent::Retired(rec));
            }
        }
        retired
    }

    pub(crate) fn cancel_processor(&mut self, rec: usize) -> bool {
        match self.job_mut(rec) {
            Some(job) if matches!(job.state, State::Activating(_)) => {
                job.state = State::Retiring;
                self.processor_work |= 1 << rec;
                true
            }
            _ => false,
        }
    }

    pub(super) unsafe fn drain_processor(&mut self, rec: usize) -> bool {
        if let Some(job) = self.job_mut(rec) {
            if matches!(job.state, State::Retiring | State::Dropped) {
                return false;
            }
            if !matches!(job.state, State::Reclaiming) {
                job.state = State::Draining;
            }
        }
        self.retire_processor(rec) == OK
    }

    pub(crate) fn retain_processor_retirement(&mut self, rec: usize) -> bool {
        match self.job_mut(rec) {
            Some(job) if matches!(job.state, State::Draining) => {
                job.state = State::Retiring;
                self.processor_work |= 1 << rec;
                true
            }
            _ => false,
        }
    }

    pub(crate) fn processor_retained(&self, rec: usize) -> bool {
        self.job(rec)
            .is_some_and(|j| matches!(j.state, State::Retiring | State::Reclaiming))
    }

    /// Does record `rec` hold a processor job (staged, running or being retired)?
    pub(crate) fn processor_held(&self, rec: usize) -> bool {
        self.job(rec).is_some()
    }

    /// A consumer went down with its package: its processor is retired. If the provider has not acknowledged yet, the job stays held in `Dropped` until it does.
    pub(crate) unsafe fn processor_dropped(&mut self, rec: usize) {
        if self.processor_held(rec) && self.retire_processor(rec) != OK {
            if let Some(job) = self.job_mut(rec) {
                job.state = State::Dropped;
            }
            self.processor_work |= 1 << rec;
        }
    }

    #[cfg(test)]
    pub(crate) fn hold_processor_for_test(&mut self, rec: usize) {
        self.processors[rec] = Job { kind: 0, provider: 0, state: State::Active };
    }

    pub(crate) fn processor_reclaimed(&mut self, rec: usize) {
        self.processors[rec] = Job::FREE;
        self.processor_work &= !(1 << rec);
    }

    pub(super) unsafe fn retire_processor(&mut self, rec: usize) -> i32 {
        let Some(job) = self.job(rec) else {
            return OK;
        };
        if matches!(job.state, State::Reclaiming) {
            return OK;
        }
        let table = services();
        let Ok(row) = provider(table, job.kind, job.provider) else {
            return E_BUSY;
        };
        let result = row.retire_processor(table.core, rec as u8 + 1);
        if result == OK {
            self.processor_reclaimed(rec);
        }
        if result == LOADING {
            E_BUSY
        } else {
            result
        }
    }
}

#[cfg(test)]
mod tests;

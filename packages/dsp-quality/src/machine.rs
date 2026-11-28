//! Call the device voice adapter and one machine on a persistent SHARC rig.

pub(crate) mod baseline;
mod block;
mod call_registers;
pub(crate) mod cases;
pub(crate) mod placement;
pub(crate) mod preview;
pub(crate) mod report;
mod sample_pool;
pub(crate) mod spec;
mod standins;
mod writes;

use sharc_native::GenCore;
use sharc_rig::{Call, CallResult, Op, Request, Session};

use crate::context::registers;
use crate::placement::{RETURN_SW, SLOTS, STACK, STOCK_BP, TABLE};
use crate::py_random::PyRandom;

pub(crate) use self::block::MachineBlock;
use self::call_registers::CallRegisters;
use self::placement::{FRAME, MachineBuild, RELEASE, TYPE_CACHE, UNPACK_BP};
use self::spec::{Layout, MachineSpec};

const RECORDS: u32 = 0x2009_3000;
const REC: u32 = 0x1d8;
const OUT: u32 = 0x2009_8000;
const TRACKS: u32 = 16;
const STEPS: u64 = 400_000;
const NAN: u32 = u32::MAX;
const BLOCK_WORDS: u32 = 32;

pub(crate) struct MachineRig<'a> {
    session: Session,
    spec: &'a MachineSpec,
    built: &'a MachineBuild,
    track: u32,
    trigger: bool,
    release: bool,
    pending: Vec<Op>,
    rng: PyRandom,
    entry: u32,
    mask: u32,
    call_regs: CallRegisters,
}

impl<'a> MachineRig<'a> {
    pub(crate) fn open(
        core: &'static GenCore,
        spec: &'a MachineSpec,
        built: &'a MachineBuild,
        track: u32,
        fill_seed: Option<u32>,
    ) -> Result<Self, String> {
        Self::open_with_fill(core, spec, built, track, |address| {
            fill_seed.map_or(NAN, |seed| fill_word(address, seed))
        })
    }

    pub(crate) fn open_zeroed(
        core: &'static GenCore,
        spec: &'a MachineSpec,
        built: &'a MachineBuild,
        track: u32,
    ) -> Result<Self, String> {
        Self::open_with_fill(core, spec, built, track, |_| 0)
    }

    fn open_with_fill(
        core: &'static GenCore,
        spec: &'a MachineSpec,
        built: &'a MachineBuild,
        track: u32,
        fill: impl Fn(u32) -> u32,
    ) -> Result<Self, String> {
        let entry = built.pc("_dv_entry")?;
        let mask = *built.data.get("_dv_mask").ok_or("no adapter type mask")?;
        let request = Request {
            return_sw: RETURN_SW,
            breaks: vec![STOCK_BP, UNPACK_BP],
            watch: built.module_code.clone(),
            code: built.code.clone(),
            image: None,
            ops: vec![Op::Poke(standins::initial_pokes(spec, built, fill)?)],
        };
        let (mut session, ops) = Session::with_core(request, core)?;
        session.ops(&ops)?;
        let mut rng = PyRandom::new(0xd1617);
        let call_regs = CallRegisters::new(spec.layout, &mut rng)?;
        let mut rig = Self {
            session,
            spec,
            built,
            track,
            trigger: false,
            release: false,
            pending: Vec::new(),
            rng,
            entry,
            mask,
            call_regs,
        };
        rig.select_track(track)?;
        Ok(rig)
    }

    pub(crate) fn voice(&self) -> u32 {
        match self.spec.layout {
            Layout::Track => 2 * self.track,
            Layout::Slot => self.track,
        }
    }

    pub(crate) fn use_track(&mut self, track: u32) {
        self.track = track;
        self.trigger = false;
        self.release = false;
    }

    pub(crate) fn select_track(&mut self, track: u32) -> Result<(), String> {
        validate_track(track)?;
        self.use_track(track);
        let machine_type = self.spec.machine_type;
        match self.spec.layout {
            Layout::Track => self.half(TYPE_CACHE, track, machine_type),
            Layout::Slot => {
                self.half(FRAME, 74 + track, machine_type);
                self.half(FRAME, 0x52d + track, track);
            }
        }
        let spec = self.spec;
        for p in &spec.params {
            self.half(FRAME, spec.frame.index(track, p.knob), p.default);
        }
        self.set_note(60.0, 100);
        Ok(())
    }

    pub(crate) fn set_param(&mut self, id: &str, word: u32) -> Result<(), String> {
        let p = self
            .spec
            .params
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| {
                format!(
                    "{}@{}: no parameter {id}",
                    self.spec.module, self.spec.device
                )
            })?;
        self.half(FRAME, self.spec.frame.index(self.track, p.knob), word);
        Ok(())
    }

    pub(crate) fn set_note(&mut self, note: f64, velocity: u32) {
        let pitch = (note * 256.0).trunc().rem_euclid(65536.0) as u32;
        self.half(FRAME, 1 + self.track, pitch);
        self.half(FRAME, 0x1a + self.track, velocity << 8);
    }

    pub(crate) fn trigger(&mut self) {
        self.trigger = true;
    }

    pub(crate) fn release(&mut self) {
        self.release = true;
    }

    /// Fixture writes use normal-word addresses.
    pub(crate) fn poke(&mut self, address: u32, word: u32) {
        let pair = (address, word);
        match self.pending.last_mut() {
            Some(Op::Poke(pairs)) => pairs.push(pair),
            _ => self.pending.push(Op::Poke(vec![pair])),
        }
    }

    fn masked(&mut self, address: u32, mask: u32, word: u32) {
        let triple = (address, mask, word);
        match self.pending.last_mut() {
            Some(Op::PokeMasked(triples)) => triples.push(triple),
            _ => self.pending.push(Op::PokeMasked(vec![triple])),
        }
    }

    fn half(&mut self, base: u32, index: u32, word: u32) {
        let shift = 16 * (index % 2);
        self.masked(
            nw(base) + index / 2,
            0xffff << shift,
            (word & 0xffff) << shift,
        );
    }

    fn trigger_bit(&mut self, enabled: bool) {
        let bit = 1 << (16 + self.voice());
        self.masked(nw(FRAME) + 8, bit, if enabled { bit } else { 0 });
    }

    fn release_byte(&mut self, value: u32) {
        let voice = self.voice();
        let shift = 8 * (voice % 4);
        self.masked(nw(RELEASE) + voice / 4, 0xff << shift, value << shift);
    }

    /// Extra reads are (byte address, word count).
    pub(crate) fn block(
        &mut self,
        friendly: bool,
        extra: &[(u32, u32)],
    ) -> Result<MachineBlock, String> {
        validate_track(self.track)?;
        let voice = self.voice();
        let track_layout = self.spec.layout == Layout::Track;
        let out = output(self.spec.layout, voice);
        let trigger = std::mem::take(&mut self.trigger);
        let release = std::mem::take(&mut self.release);
        if trigger {
            if track_layout {
                self.poke(record_word_address(voice), 1);
            } else {
                self.trigger_bit(true);
            }
        }
        if release {
            self.release_byte(1);
        }
        for i in 0..BLOCK_WORDS {
            self.poke(nw(out) + i, NAN);
            if track_layout {
                self.poke(nw(out + 0x80) + i, NAN);
            }
        }
        self.poke(nw(self.mask), 1 << self.spec.machine_type.min(31));
        let mut reads = vec![(nw(out), BLOCK_WORDS)];
        reads.push((nw(TABLE) + 13, 1));
        if track_layout {
            reads.push((record_word_address(voice), 1));
        }
        reads.extend(extra.iter().map(|&(a, n)| (nw(a), n)));

        let context = registers(friendly, &mut self.rng);
        let result = self.call(voice, out, reads, &context);
        if trigger && !track_layout {
            self.trigger_bit(false);
        }
        if release {
            self.release_byte(0);
        }
        let result = result?;
        let stop = if track_layout { RETURN_SW } else { STOCK_BP };
        let returned = result.halt == "breakpoint" && result.final_pc == stop;
        let mut context_bad = Vec::new();
        if returned {
            for ((name, expected), (_, actual)) in context.into_iter().zip(&result.regs) {
                let actual = actual.ok_or_else(|| {
                    format!(
                        "the rig did not report register {name} (call at pc {})",
                        result.final_pc
                    )
                })?;
                if actual != expected {
                    context_bad.push(name);
                }
            }
        }
        let foreign = self.foreign_stores(out, &result.stores);
        let mut reads = result.reads.into_iter();
        let samples = read_samples(reads.next().as_deref().unwrap_or_default());
        let faults = read_word(reads.next()) & 0xffff;
        let active = if track_layout {
            read_word(reads.next())
        } else {
            0
        };
        let mut block = MachineBlock {
            samples,
            instructions: result.instructions,
            returned,
            halt: result.halt,
            final_pc: result.final_pc,
            context_bad,
            faults,
            foreign,
            active,
            extra: reads.collect(),
            implicit_failure: None,
        };
        block.implicit_failure = block.failure();
        Ok(block)
    }

    pub(crate) fn odd_block(&mut self) -> Result<[f32; 32], String> {
        validate_track(self.track)?;
        if self.spec.layout != Layout::Track {
            return Err("only the track voice adapter has voice pairs".into());
        }
        let voice = self.voice() + 1;
        let out = output(self.spec.layout, voice);
        let context = registers(true, &mut self.rng);
        let result = self.call(voice, out, vec![(nw(out), BLOCK_WORDS)], &context)?;
        if result.halt != "breakpoint" {
            return Err(format!("odd voice call halted: {}", result.halt));
        }
        Ok(read_samples(&result.reads[0]))
    }

    fn call(
        &mut self,
        voice: u32,
        out: u32,
        reads: Vec<(u32, u32)>,
        context: &[(&'static str, u32); 13],
    ) -> Result<CallResult, String> {
        self.poke(nw(STACK) - 1, RETURN_SW - 1);
        self.poke(nw(STACK), 0x2000_0ff0);
        self.pending.push(Op::Call(Call {
            pc: self.entry,
            regs: self.call_regs.values(self.spec.layout, voice, out, context),
            max_steps: STEPS,
            reads,
            read_regs: self.call_regs.context.clone(),
            profile: false,
            loads: false,
            stock_reads: Vec::new(),
            breaks: None,
            resume: false,
            specials: Vec::new(),
            read_specials: Vec::new(),
        }));
        self.session
            .ops(&std::mem::take(&mut self.pending))?
            .pop()
            .ok_or_else(|| "the machine rig returned no block result".into())
    }
}

pub(crate) fn record_word_address(voice: u32) -> u32 {
    nw(RECORDS + voice * REC + 0x1b8)
}

fn validate_track(track: u32) -> Result<(), String> {
    if track >= TRACKS {
        Err(format!("voice track {track} is outside 0..{TRACKS}"))
    } else {
        Ok(())
    }
}

fn nw(address: u32) -> u32 {
    address / 4
}

fn fill_word(address: u32, seed: u32) -> u32 {
    let mut x = (address + 1).wrapping_mul(0x9e37_79b1) ^ seed;
    if x == 0 {
        x = 1;
    }
    x ^= x << 13;
    x ^= x >> 17;
    x ^ (x << 5)
}

fn output(layout: Layout, voice: u32) -> u32 {
    match layout {
        Layout::Track => OUT + 0x80 * voice,
        Layout::Slot => OUT + 0x1000 + 0x100 * (voice + 1) + 0x10,
    }
}

fn read_word(row: Option<Vec<Option<u32>>>) -> u32 {
    row.and_then(|words| words.first().copied().flatten())
        .unwrap_or(0)
}

fn read_samples(words: &[Option<u32>]) -> [f32; 32] {
    std::array::from_fn(|i| f32::from_bits(words.get(i).copied().flatten().unwrap_or(NAN)))
}

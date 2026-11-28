//! Run the real master or send hook for one effect on a persistent SHARC rig.

use sharc_native::{GenCore, vectors};
use sharc_rig::{Call, CallResult, Op, Request, Session};

use crate::py_random::PyRandom;

use crate::placement::{
    AUTO_STATE_BYTES, DATA_END, FX_FADETAB, FX_MASTER, FX_RETURN, FX_SLOTMAP, FX_TRACKBUS, FxBuild,
    RETURN_SW, SLOTS, STACK, STOCK_BP, SW_ALIAS_BASE, TABLE,
};

const ROW_WORDS: u32 = 24;
const MAX_ROWS: u32 = 4;
const MAX_PARAMS: usize = 8;
const TRACKS: u32 = 16;
const SEND_TRACK: u32 = 2;
const BLOCK_WORDS: u32 = 64;
const SLOT_WORDS: u32 = 16;
const GUARD_WORDS: u32 = 16;
const POISON: u32 = 0x7fc0_0001;
const FX_MAGIC: u32 = 0x444b_4658;

const PC: u32 = 0;
const DESC: u32 = 1;
const STATE: u32 = 2;
const ENABLED: u32 = 3;
const P0: u32 = 4;
const MIX: u32 = 13;
const NFAULT: u32 = 17;
const ROUTE: u32 = 18;
const AMT0: u32 = 19;

const CONTEXT: [(&str, u32); 13] = [
    ("M5", 0),
    ("M6", 1),
    ("M7", u32::MAX),
    ("M13", 0),
    ("M14", 1),
    ("M15", u32::MAX),
    ("L0", 0),
    ("L1", 0),
    ("L2", 0),
    ("L3", 0),
    ("L4", 0),
    ("L5", 0),
    ("MODE1", 0x0101_1800),
];

pub(crate) struct FxBlock {
    pub(crate) scratch: [f32; 64],
    pub(crate) master: [f32; 64],
    pub(crate) ret: [f32; 64],
    pub(crate) instructions: u64,
    pub(crate) implicit_failure: Option<String>,
    pub(crate) state: Option<Vec<Option<u32>>>,
}

pub(crate) struct FxRig {
    session: Session,
    desc: [u32; 6],
    state: u32,
    state_read_words: u32,
    scratch: u32,
    master_entry: u32,
    send_entry: u32,
    registers: Vec<(String, usize, u32)>,
    allowed: Vec<(u32, u32)>,
    nearby: [(u32, u32, &'static str); 4],
    faults: u32,
}

impl FxRig {
    pub(crate) fn open(
        core: &'static GenCore,
        built: &FxBuild,
        process: &str,
        desc: &str,
        params: &[f32],
        mix: u32,
        watch: bool,
    ) -> Result<Self, String> {
        let desc_address = built.data(desc)?;
        let desc_words = description(built, desc, desc_address)?;
        if desc_words[0] != FX_MAGIC || desc_words[1] != 1 || desc_words[2] > MAX_PARAMS as u32 {
            return Err(format!("{desc} is no v1 dk_fx_desc"));
        }
        let state_bytes = desc_words[3];
        if !state_bytes.is_multiple_of(4) {
            return Err(format!(
                "{desc} state size must be a multiple of four bytes"
            ));
        }
        let stack_bytes = desc_words[5];
        let stack_bottom = STACK
            .checked_sub(stack_bytes)
            .ok_or("FX stack exceeds rig memory")?;

        let mut pokes = Vec::new();
        fill(&mut pokes, TABLE, (MAX_ROWS + 1) * ROW_WORDS, 0);
        fill(&mut pokes, FX_MASTER, BLOCK_WORDS, 0);
        fill(&mut pokes, FX_RETURN, BLOCK_WORDS, 0);
        fill(&mut pokes, FX_TRACKBUS, TRACKS * BLOCK_WORDS, 0);
        fill(&mut pokes, FX_FADETAB, TRACKS / 4, 0);
        fill(&mut pokes, FX_SLOTMAP, TRACKS / 2, 0);
        for init in &built.inits {
            for (index, bytes) in init.bytes.chunks_exact(4).enumerate() {
                let value = if init.bss {
                    POISON
                } else {
                    u32::from_le_bytes(bytes.try_into().unwrap())
                };
                pokes.push((nw(init.address) + index as u32, value));
            }
        }

        let (state, state_read_words) = if state_bytes < AUTO_STATE_BYTES {
            (built.data("_fx_auto_state0")?, AUTO_STATE_BYTES / 4)
        } else {
            // Match reserveLargeStates: the extended state starts after placement, with a poison guard.
            let end = built
                .inits
                .iter()
                .map(|init| init.address + init.bytes.len() as u32)
                .max()
                .ok_or("FX placement has no initial data")?;
            let address = (end + 7) & !7;
            let words = state_bytes / 4 + GUARD_WORDS;
            if words > (DATA_END - address) / 4 {
                return Err(format!("FX state ({state_bytes} bytes) exceeds rig L2"));
            }
            fill(&mut pokes, address, words, POISON);
            (address, words)
        };

        fill(&mut pokes, SLOTS, SLOT_WORDS, 0);
        pokes.extend([
            (nw(SLOTS) + 2, built.pc("_fx_dispatch")?),
            (nw(SLOTS) + 3, built.pc("_fxs_dispatch")?),
            (nw(TABLE) + PC, built.pc(process)?),
            (nw(TABLE) + DESC, desc_address),
            (nw(TABLE) + STATE, state),
            (nw(TABLE) + ENABLED, 1),
            (nw(TABLE) + MIX, mix),
        ]);

        let scratch = built.data("_fx_scratch")?;
        let master_entry = built.pc("_fx_entry")?;
        let send_entry = built.pc("_fxs_entry")?;
        let registers = registers()?;
        let mut allowed = built.module_data.clone();
        allowed.extend([
            (scratch, 4 * BLOCK_WORDS),
            (state, state_bytes),
            (stack_bottom, stack_bytes),
        ]);
        let nearby = [
            (built.data("_fx_save")?, 128, "adapter save area"),
            (built.data("_fx_in")?, 16, "dk_fx_in"),
            (
                FX_MASTER,
                4 * BLOCK_WORDS,
                "the master block (read only for an effect)",
            ),
            (TABLE, (MAX_ROWS + 1) * ROW_WORDS * 4, "the chain table"),
        ];
        let request = Request {
            return_sw: RETURN_SW,
            breaks: vec![STOCK_BP],
            watch: if watch {
                built.module_code.clone()
            } else {
                Vec::new()
            },
            code: built.code.clone(),
            image: None,
            ops: vec![Op::Poke(pokes)],
        };
        let (mut session, ops) = Session::with_core(request, core)?;
        session.ops(&ops)?;
        let mut rig = Self {
            session,
            desc: desc_words,
            state,
            state_read_words,
            scratch,
            master_entry,
            send_entry,
            registers,
            allowed,
            nearby,
            faults: 0,
        };
        rig.set_params(params)?;
        Ok(rig)
    }

    pub(crate) fn desc(&self) -> [u32; 6] {
        self.desc
    }

    pub(crate) fn state_bytes(&self) -> u32 {
        self.desc[3]
    }

    pub(crate) fn set_params(&mut self, params: &[f32]) -> Result<(), String> {
        if params.len() > self.desc[2] as usize || params.iter().any(|value| !value.is_finite()) {
            return Err(format!(
                "expected up to {} finite float32 parameter values",
                self.desc[2]
            ));
        }
        self.set_param_words(
            &params
                .iter()
                .map(|value| value.to_bits())
                .collect::<Vec<_>>(),
        )
    }

    pub(crate) fn set_param_words(&mut self, params: &[u32]) -> Result<(), String> {
        if params.len() > self.desc[2] as usize {
            return Err(format!("expected up to {} parameter words", self.desc[2]));
        }
        let pokes = params
            .iter()
            .enumerate()
            .map(|(i, &word)| (nw(TABLE) + P0 + i as u32, word))
            .collect();
        self.session.ops(&[Op::Poke(pokes)])?;
        Ok(())
    }

    pub(crate) fn set_enabled(&mut self, enabled: bool) -> Result<(), String> {
        self.session
            .ops(&[Op::Poke(vec![(nw(TABLE) + ENABLED, u32::from(enabled))])])?;
        Ok(())
    }

    pub(crate) fn draw_hostile_context(&mut self, rng: &mut PyRandom) {
        let context = crate::context::registers(false, rng);
        for ((_, _, value), (_, next)) in self.registers.iter_mut().zip(context) {
            *value = next;
        }
    }

    pub(crate) fn set_mix(&mut self, mix: u32) -> Result<(), String> {
        self.session
            .ops(&[Op::Poke(vec![(nw(TABLE) + MIX, mix)])])?;
        Ok(())
    }

    pub(crate) fn set_send_amount(&mut self, amount: u8) -> Result<(), String> {
        if amount > 127 {
            return Err("send amount must be between 0 and 127".into());
        }
        let mut pokes = vec![
            (nw(TABLE) + ROUTE, 1),
            (
                nw(TABLE) + AMT0 + SEND_TRACK / 4,
                u32::from(amount) << (8 * (SEND_TRACK % 4)),
            ),
        ];
        for word in 0..TRACKS / 2 {
            let slot = 2 * word;
            pokes.push((nw(FX_SLOTMAP) + word, slot | ((slot + 1) << 16)));
        }
        self.session.ops(&[Op::Poke(pokes)])?;
        Ok(())
    }

    pub(crate) fn fill_state(&mut self, value: u32) -> Result<(), String> {
        let mut pokes = Vec::new();
        fill(&mut pokes, self.state, self.state_bytes() / 4, value);
        self.session.ops(&[Op::Poke(pokes)])?;
        Ok(())
    }

    pub(crate) fn block(
        &mut self,
        input: &[f32; 64],
        send: Option<&[f32; 64]>,
        read_state: bool,
    ) -> Result<FxBlock, String> {
        let mut pokes = Vec::new();
        write_block(&mut pokes, FX_MASTER, input);
        let pc = if let Some(send) = send {
            write_block(&mut pokes, FX_TRACKBUS + SEND_TRACK * BLOCK_WORDS * 4, send);
            fill(&mut pokes, FX_RETURN, BLOCK_WORDS, 0);
            self.send_entry
        } else {
            self.master_entry
        };
        pokes.extend([(nw(STACK) - 1, RETURN_SW - 1), (nw(STACK), 0x2000_0ff0)]);
        let mut reads = vec![
            (nw(FX_MASTER), BLOCK_WORDS),
            (nw(FX_RETURN), BLOCK_WORDS),
            (nw(self.scratch), BLOCK_WORDS),
            (nw(TABLE) + NFAULT, 1),
        ];
        if read_state {
            reads.push((nw(self.state), self.state_read_words));
        }
        let call = Call {
            pc,
            regs: self
                .registers
                .iter()
                .map(|(_, code, value)| (*code, *value))
                .collect(),
            max_steps: 200_000,
            reads,
            read_regs: self
                .registers
                .iter()
                .map(|(name, code, _)| (name.clone(), *code))
                .collect(),
            profile: false,
            loads: false,
            stock_reads: Vec::new(),
            breaks: None,
            resume: false,
            specials: Vec::new(),
            read_specials: Vec::new(),
        };
        let mut replies = self.session.ops(&[Op::Poke(pokes), Op::Call(call)])?;
        let mut result = replies.pop().ok_or("the FX rig returned no block result")?;
        let faults = result.reads[3][0].unwrap_or(0);
        let implicit_failure = self.failure(&result, faults)?;
        self.faults = faults;
        let state = if read_state { result.reads.pop() } else { None };
        Ok(FxBlock {
            master: read_block(&result.reads[0]),
            ret: read_block(&result.reads[1]),
            scratch: read_block(&result.reads[2]),
            instructions: result.instructions,
            implicit_failure,
            state,
        })
    }

    fn failure(&self, result: &CallResult, faults: u32) -> Result<Option<String>, String> {
        if result.halt != "breakpoint" || result.final_pc != STOCK_BP {
            return Ok(Some(format!(
                "the hook did not return (halt {})",
                result.halt
            )));
        }
        if faults != self.faults {
            return Ok(Some("the adapter refused the block".into()));
        }
        let mut changed = Vec::new();
        for ((name, _, expected), (_, actual)) in self.registers.iter().zip(&result.regs) {
            let actual = actual.ok_or_else(|| {
                format!(
                    "the rig did not report register {name} (call at pc {})",
                    result.final_pc
                )
            })?;
            if actual != *expected {
                changed.push(name.as_str());
            }
        }
        if !changed.is_empty() {
            return Ok(Some(format!(
                "registers {} did not come back",
                changed.join(",")
            )));
        }
        let stores = self.foreign_stores(&result.stores);
        if !stores.is_empty() {
            return Ok(Some(format!(
                "the module wrote memory it does not own ({})",
                stores.join("; ")
            )));
        }
        Ok(None)
    }

    fn foreign_stores(&self, stores: &[(u32, u32, u32)]) -> Vec<String> {
        stores
            .iter()
            .filter_map(|&(pc, raw, width)| {
                let address = raw.checked_sub(SW_ALIAS_BASE).unwrap_or(raw);
                if self.allowed.iter().any(|&(start, size)| {
                    address >= start && address.saturating_add(width) <= start + size
                }) {
                    return None;
                }
                let near = self
                    .nearby
                    .iter()
                    .find(|&&(start, size, _)| (start..start + size).contains(&address));
                let place = match near {
                    Some(&(start, _, name)) => format!("inside {name} +{:#x}", address - start),
                    None => "unknown memory".to_string(),
                };
                Some(format!(
                    "store of {width} bytes to {address:#x} at pc {pc:#x}, {place}"
                ))
            })
            .take(4)
            .collect()
    }
}

fn description(built: &FxBuild, symbol: &str, address: u32) -> Result<[u32; 6], String> {
    let bytes = built
        .inits
        .iter()
        .find_map(|init| {
            let offset = address.checked_sub(init.address)? as usize;
            init.bytes.get(offset..offset + 24)
        })
        .ok_or_else(|| format!("no complete FX descriptor at {symbol}"))?;
    Ok(std::array::from_fn(|i| {
        u32::from_le_bytes(bytes[i * 4..(i + 1) * 4].try_into().unwrap())
    }))
}

fn registers() -> Result<Vec<(String, usize, u32)>, String> {
    let mut marks = Vec::new();
    marks.extend((0..16).map(|n| (format!("R{n}"), 0x7000 + n)));
    marks.extend(
        [0, 1, 2, 3, 4, 5, 12, 13, 8, 9, 10, 11, 14, 15]
            .into_iter()
            .enumerate()
            .map(|(i, n)| (format!("I{n}"), 0x2000_0010 + 0x10 * i as u32)),
    );
    marks.extend(
        [
            ("M1", 11),
            ("M2", 12),
            ("M3", 13),
            ("M4", 14),
            ("M8", 5),
            ("M9", 6),
            ("M10", 7),
            ("M11", 8),
            ("M12", 9),
            ("B3", 0x2000_0040),
        ]
        .map(|(n, v)| (n.to_string(), v)),
    );
    marks.sort_unstable();
    marks.extend([("I6".to_string(), STACK), ("I7".to_string(), STACK)]);
    CONTEXT
        .into_iter()
        .map(|(n, v)| (n.to_string(), v))
        .chain(marks)
        .map(|(name, value)| {
            let code = (0..128)
                .find(|&code| vectors::ureg_name(code) == name)
                .ok_or_else(|| format!("unknown FX rig register {name}"))?;
            Ok((name, code, value))
        })
        .collect()
}

fn nw(address: u32) -> u32 {
    address / 4
}

fn fill(pokes: &mut Vec<(u32, u32)>, address: u32, words: u32, value: u32) {
    pokes.extend((0..words).map(|i| (nw(address) + i, value)));
}

fn write_block(pokes: &mut Vec<(u32, u32)>, address: u32, samples: &[f32; 64]) {
    pokes.extend(
        samples
            .iter()
            .enumerate()
            .map(|(i, value)| (nw(address) + i as u32, value.to_bits())),
    );
}

fn read_block(words: &[Option<u32>]) -> [f32; 64] {
    std::array::from_fn(|i| f32::from_bits(words[i].unwrap_or(0)))
}

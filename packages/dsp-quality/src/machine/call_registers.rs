//! Registers set at the voice adapter's entry.

use sharc_native::vectors;

use crate::context::registers;
use crate::py_random::PyRandom;

use super::{Layout, REC, RECORDS, STACK};

pub(super) struct CallRegisters {
    saved: Vec<(usize, u32)>,
    dynamic: [usize; 4],
    pub(super) context: Vec<(String, usize)>,
}

impl CallRegisters {
    pub(super) fn new(layout: Layout, rng: &mut PyRandom) -> Result<Self, String> {
        let saved = [
            ("R3", 0x7003),
            ("R5", 0x7005),
            ("R6", 0x7006),
            ("R7", 0x7007),
            ("R9", 0x7009),
            ("R10", 0x700a),
            ("R11", 0x700b),
            ("R13", 0x700d),
            ("I0", 0x2000_0010),
            ("I1", 0x2000_0020),
            ("I2", 0x2000_0030),
            ("I3", 0x2000_0040),
            ("I5", 0x2000_0050),
            ("M1", 11),
            ("M2", 12),
            ("M3", 13),
            ("I8", 0x2000_0080),
            ("I9", 0x2000_0090),
            ("M8", 5),
            ("I6", STACK),
            ("I7", STACK),
        ];
        let dynamic_end = match layout {
            Layout::Track => "R14",
            Layout::Slot => "R15",
        };
        Ok(Self {
            saved: saved
                .into_iter()
                .chain((layout == Layout::Track).then_some(("R15", 0x700f)))
                .map(|(name, value)| Ok((reg_code(name)?, value)))
                .collect::<Result<_, String>>()?,
            dynamic: [
                reg_code("R4")?,
                reg_code("R8")?,
                reg_code("R12")?,
                reg_code(dynamic_end)?,
            ],
            context: registers(true, rng)
                .into_iter()
                .map(|(name, _)| Ok((name.to_string(), reg_code(name)?)))
                .collect::<Result<_, String>>()?,
        })
    }

    pub(super) fn values(
        &self,
        layout: Layout,
        voice: u32,
        out: u32,
        context: &[(&'static str, u32); 13],
    ) -> Vec<(usize, u32)> {
        let dynamic = match layout {
            Layout::Track => [RECORDS + voice * REC, out, 32, 32 - voice],
            Layout::Slot => [0, out, out, 16 - voice],
        };
        self.saved
            .iter()
            .copied()
            .chain(self.dynamic.into_iter().zip(dynamic))
            .chain(
                self.context
                    .iter()
                    .zip(context)
                    .map(|((_, code), (_, value))| (*code, *value)),
            )
            .collect()
    }
}

fn reg_code(name: &str) -> Result<usize, String> {
    (0..128)
        .find(|&code| vectors::ureg_name(code) == name)
        .ok_or_else(|| format!("unknown machine rig register {name}"))
}

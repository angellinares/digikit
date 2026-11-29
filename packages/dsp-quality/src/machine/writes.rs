//! Check the writes made by the module against its declared memory.

use crate::placement::SW_ALIAS_BASE;

use super::placement::DIAG;
use super::{BLOCK_WORDS, FRAME, Layout, MachineRig, OUT, RECORDS, STACK, TABLE, TYPE_CACHE};

const DEFAULT_STACK_BYTES: u32 = 256;

impl MachineRig<'_> {
    pub(super) fn foreign_stores(&self, out: u32, stores: &[(u32, u32, u32)]) -> Vec<String> {
        if stores.is_empty() {
            return Vec::new();
        }
        let allowed = self.allowed(out);
        // Session only records stores made by the module's code.
        stores
            .iter()
            .filter_map(|&(pc, raw, width)| {
                let address = raw.checked_sub(SW_ALIAS_BASE).unwrap_or(raw);
                if allowed.iter().any(|region| region.covers(address, width)) {
                    return None;
                }
                let routine = self.routine(pc);
                let near = self.near(address, &allowed);
                Some(format!(
                    "in {routine}: store of {width} bytes to {address:#x} at pc {pc:#x}, {near}"
                ))
            })
            .take(4)
            .collect()
    }

    fn allowed(&self, out: u32) -> Vec<Region<'static>> {
        let mut allowed = vec![Region::new(out, 4 * BLOCK_WORDS, "output block")];
        let right = match self.spec.layout {
            Layout::Track => Some(out + 0x80),
            Layout::Slot => self
                .built
                .data
                .get("_gs_rbuf")
                .map(|base| base + 4 * BLOCK_WORDS * self.voice()),
        };
        if let Some(right) = right {
            allowed.push(Region::new(right, 4 * BLOCK_WORDS, "right output block"));
        }
        if let Some(&size) = self.built.desc.get(4) {
            allowed.push(Region::new(
                self.built.state + self.built.stride * self.track,
                size,
                "voice state",
            ));
        }
        allowed.extend(
            self.built
                .module_data
                .iter()
                .map(|&(address, size)| Region::new(address, size, "module data")),
        );
        let stack = self
            .built
            .desc
            .get(7)
            .copied()
            .unwrap_or(DEFAULT_STACK_BYTES);
        let module_sp = STACK - self.adapter_frame_size();
        let start = module_sp.saturating_sub(stack);
        allowed.push(Region::new(start, module_sp - start, "module stack"));
        allowed
    }

    fn adapter_frame_size(&self) -> u32 {
        match self.spec.layout {
            Layout::Track => 4 * 40,
            Layout::Slot => 0,
        }
    }

    /// Use the nearest entry point at or below the instruction PC.
    fn routine(&self, pc: u32) -> &'static str {
        let render = self.built.symbols[&self.spec.entry];
        if let Some(note_on) = self
            .spec
            .note_on
            .as_ref()
            .map(|symbol| self.built.symbols[symbol])
            && note_on <= pc
            && (render > pc || note_on > render)
        {
            return "note_on";
        }
        "render"
    }

    fn near(&self, address: u32, allowed: &[Region<'_>]) -> String {
        let built = self.built;
        for &(start, size) in &built.wrapper_data {
            if let Some(name) = Region::new(start, size, "adapter data").contains(address) {
                return name;
            }
        }
        if let (Some(&voices), Some(&size)) = (built.desc.get(3), built.desc.get(4)) {
            for voice in 0..voices {
                let start = built.state + built.stride * voice;
                if let Some(name) =
                    Region::new(start, size, &format!("voice {voice} state")).contains(address)
                {
                    return name;
                }
            }
            let region = Region::new(built.state, built.stride * voices, "voice state array");
            if let Some(name) = region.contains(address) {
                return name;
            }
        }
        let frame = self.adapter_frame_size();
        for (start, size, name) in [
            (STACK - frame, frame, "adapter frame"),
            (FRAME, 0x1000, "frame copy"),
            (RECORDS, 0x1000, "voice records"),
            (TYPE_CACHE, 0x1000, "type cache"),
            (TABLE, 0x1000, "registry"),
            (OUT, 0x1000, "output buffers"),
            (DIAG, 0x1000, "adapter diagnostics"),
        ] {
            if let Some(name) = Region::new(start, size, name).contains(address) {
                return name;
            }
        }
        if let Some(region) = allowed.iter().min_by_key(|r| r.distance(address))
            && region.distance(address) <= 64
        {
            if address >= region.end {
                return format!(
                    "{} bytes past the end of its own {}",
                    address - region.end,
                    region.name
                );
            }
            if address < region.start {
                return format!(
                    "{} bytes before its own {}",
                    region.start - address,
                    region.name
                );
            }
            return format!("crosses the end of its own {}", region.name);
        }
        "unknown memory".into()
    }
}

struct Region<'a> {
    start: u32,
    end: u32,
    name: &'a str,
}

impl<'a> Region<'a> {
    fn new(start: u32, size: u32, name: &'a str) -> Self {
        Self {
            start,
            end: start.saturating_add(size),
            name,
        }
    }

    fn contains(&self, address: u32) -> Option<String> {
        (self.start..self.end)
            .contains(&address)
            .then(|| format!("inside {} +{:#x}", self.name, address - self.start))
    }

    fn covers(&self, address: u32, width: u32) -> bool {
        address >= self.start && address.saturating_add(width) <= self.end
    }

    fn distance(&self, address: u32) -> u32 {
        address.abs_diff(self.start).min(address.abs_diff(self.end))
    }
}

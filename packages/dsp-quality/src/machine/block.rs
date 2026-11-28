//! The observations from one call to the voice adapter.

use super::STEPS;

pub(crate) struct MachineBlock {
    pub(crate) samples: [f32; 32],
    pub(crate) instructions: u64,
    pub(crate) returned: bool,
    pub(crate) halt: String,
    pub(crate) final_pc: u32,
    pub(crate) context_bad: Vec<&'static str>,
    pub(crate) faults: u32,
    pub(crate) foreign: Vec<String>,
    pub(crate) active: u32,
    pub(crate) extra: Vec<Vec<Option<u32>>>,
    pub(crate) implicit_failure: Option<String>,
}

impl MachineBlock {
    pub(super) fn failure(&self) -> Option<String> {
        if !self.returned {
            return Some(format!(
                "the call did not return within {STEPS} steps (halt {} at {:#x}, {} instructions)",
                self.halt, self.final_pc, self.instructions
            ));
        }
        if self.faults != 0 {
            return Some(format!(
                "the runtime guard stepped in ({} fault(s))",
                self.faults
            ));
        }
        if !self.foreign.is_empty() {
            return Some(format!(
                "the module wrote memory it does not own ({})",
                self.foreign.join("; ")
            ));
        }
        if !self.context_bad.is_empty() {
            return Some(format!(
                "the context registers {} did not come back",
                self.context_bad.join(",")
            ));
        }
        self.samples
            .iter()
            .position(|sample| !sample.is_finite())
            .map(|i| format!("output sample {i} is not finite"))
    }
}

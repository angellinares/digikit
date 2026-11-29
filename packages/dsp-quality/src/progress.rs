use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

/// Live observations from the same evaluation that produces the saved report.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Progress {
    Stage {
        stage: Stage,
    },
    CaseList {
        section: Stage,
        cases: Vec<CasePlan>,
    },
    CaseStarted {
        id: String,
    },
    BlockProgress {
        id: String,
        completed: usize,
        total: usize,
    },
    CheckFinished {
        id: String,
        index: usize,
        check: Value,
    },
    CaseFinished {
        id: String,
        result: Value,
    },
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Preparing,
    Baseline,
    ModuleChecks,
    Listening,
    Writing,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CasePlan {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tap: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_blocks: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub check_names: Vec<String>,
}

pub type ProgressSink<'a> = dyn FnMut(Progress) + 'a;

pub(crate) struct Observer<'a> {
    sink: Option<&'a mut ProgressSink<'a>>,
    last_block: Instant,
}

const BLOCK_INTERVAL: Duration = Duration::from_millis(250);

impl<'a> Observer<'a> {
    pub(crate) fn new(sink: Option<&'a mut ProgressSink<'a>>) -> Self {
        Self {
            sink,
            last_block: Instant::now(),
        }
    }

    pub(crate) fn emit(&mut self, event: impl FnOnce() -> Progress) {
        if let Some(sink) = self.sink.as_mut() {
            sink(event());
        }
    }

    pub(crate) fn stage(&mut self, stage: Stage) {
        self.emit(|| Progress::Stage { stage });
    }

    pub(crate) fn blocks(&mut self, id: &str, completed: usize, total: usize) {
        if self.sink.is_some() {
            self.blocks_at(id, completed, total, Instant::now());
        }
    }

    fn blocks_at(&mut self, id: &str, completed: usize, total: usize, now: Instant) {
        if now.duration_since(self.last_block) >= BLOCK_INTERVAL {
            self.last_block = now;
            self.emit(|| Progress::BlockProgress {
                id: id.into(),
                completed,
                total,
            });
        }
    }

    pub(crate) fn start_case(&mut self, id: &str) {
        self.emit(|| Progress::CaseStarted { id: id.into() });
    }

    pub(crate) fn finish_case(&mut self, id: &str, result: &Value) {
        self.emit(|| Progress::CaseFinished {
            id: id.into(),
            result: result.clone(),
        });
    }
}

pub(crate) fn case_id(file: &str, index: usize) -> String {
    format!("{file}#{}", index + 1)
}

#[cfg(test)]
mod tests;

//! Declarative checks on named takes, stateless: no run is needed, so a USB capture is checked the same way as an emulator one.
//!
//! The body is `{"checks": [spec, ..], "takes": {name: {"rate": 48000, "pcm_b64": ".."}}}` (interleaved stereo float32 little endian);
//! the reply is `[{"pass", "evidence", "error"}, ..]`, one per check. The analysis is `dsp-quality`.
use std::collections::BTreeMap;

use dsp_quality::{Take, check_takes};
use serde::Deserialize;
use serde_json::Value;

use crate::base64;

#[derive(Deserialize)]
struct Request {
    checks: Vec<Value>,
    takes: BTreeMap<String, Capture>,
}

#[derive(Deserialize)]
struct Capture {
    rate: u32,
    pcm_b64: String,
}

pub fn check_takes_json(body: &Value) -> Result<Value, String> {
    let request = Request::deserialize(body).map_err(|e| format!("check request: {e}"))?;
    let mut takes = BTreeMap::new();
    for (name, capture) in request.takes {
        let bytes = base64::decode(&capture.pcm_b64)?;
        if bytes.len() % 4 != 0 {
            return Err(format!("take {name}: PCM is not whole float32 words"));
        }
        let pcm = bytes
            .chunks_exact(4)
            .map(|word| f32::from_le_bytes([word[0], word[1], word[2], word[3]]))
            .collect();
        let take = Take::new(capture.rate, pcm).map_err(|e| format!("take {name}: {e}"))?;
        takes.insert(name, take);
    }
    serde_json::to_value(check_takes(&request.checks, &takes)).map_err(|e| e.to_string())
}

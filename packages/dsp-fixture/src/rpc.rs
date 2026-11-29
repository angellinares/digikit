//! Session-scoped controller calls and the fixture's RPC allowlist.
use digi_control::Handle;
use serde_json::Value;

use crate::fixtures::Fixtures;

/// A controller call, optionally scoped to an emulator session (the token is checked first by the controller).
pub fn call_method(
    handle: &Handle,
    method: &str,
    params: Option<Value>,
    session: Option<u64>,
) -> Result<Value, String> {
    if method == "quit" {
        return Err("quit is not available to the webview".into());
    }
    let mut params = params.unwrap_or_else(|| serde_json::json!({}));
    let Some(fields) = params.as_object_mut() else {
        return Err("params must be an object".into());
    };
    if let Some(session) = session {
        fields.insert("session".into(), session.into());
    }
    // the "(code N)" suffix stays: the webview turns it into `Error.code`
    handle.call(method, params).map_err(|e| e.to_string())
}

impl Fixtures {
    pub fn rpc(&self, run: &str, method: &str, params: Option<Value>) -> Result<Value, String> {
        if !matches!(
            method,
            "status"
                | "midi.usb.in"
                | "midi.usb.out"
                | "input.button"
                | "input.turn"
                | "framebuffer.get"
        ) {
            return Err(format!("{method} is unavailable in the target fixture."));
        }
        // The call runs without the state lock, so a slow reply never blocks `close` or `release`.
        let handle = self.with(|slot| {
            Ok(crate::fixtures::active(slot, run)?
                .running()?
                .handle
                .clone())
        })?;
        call_method(&handle, method, params, None)
    }
}

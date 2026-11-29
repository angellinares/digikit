//! The JSON-lines request protocol of the `dsp-fixture` CLI: one request in, one value or error text out.
use serde::Deserialize;
use serde_json::{Value, json};

use crate::base64;
use crate::fixtures::Fixtures;
use crate::spec::FixturePhase;

fn field<T: for<'de> Deserialize<'de>>(params: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(params[name].clone()).map_err(|e| format!("param {name}: {e}"))
}

fn to_value(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

/// Run one method (blocking) with its params object.
pub fn handle_request(fixtures: &Fixtures, method: &str, params: &Value) -> Result<Value, String> {
    match method {
        "prepare" => to_value(fixtures.prepare(
            field(params, "module")?,
            field(params, "device")?,
            params["project_flow"].as_bool().unwrap_or(false),
        )?),
        "open" => {
            let phase: FixturePhase = field(params, "phase")?;
            fixtures.open(&field::<String>(params, "run")?, phase)?;
            Ok(Value::Null)
        }
        "rpc" => {
            let extra = params.get("params").filter(|v| !v.is_null()).cloned();
            fixtures.rpc(
                &field::<String>(params, "run")?,
                &field::<String>(params, "method")?,
                extra,
            )
        }
        "capture_start" => Ok(json!(
            fixtures.capture_start(&field::<String>(params, "run")?)?
        )),
        "capture_finish" => {
            let pcm = fixtures.capture_finish(
                &field::<String>(params, "run")?,
                field(params, "id")?,
                field(params, "cancel")?,
            )?;
            Ok(json!({"pcm_b64": base64::encode(&pcm)}))
        }
        "publish_take" => {
            let pcm = base64::decode(&field::<String>(params, "pcm_b64")?)?;
            let rate = match &params["rate"] {
                Value::Number(n) => n.to_string(),
                Value::String(s) => s.clone(),
                _ => return Err("param rate: expected a number".into()),
            };
            Ok(json!(fixtures.publish_take(
                &field::<String>(params, "run")?,
                &field::<String>(params, "name")?,
                &rate,
                &pcm,
            )?))
        }
        "publish_report" => Ok(json!(fixtures.publish_report(
            &field::<String>(params, "run")?,
            field::<String>(params, "json")?.as_bytes(),
        )?)),
        "reserve_run" => {
            to_value(fixtures.reserve_run(field(params, "module")?, field(params, "device")?)?)
        }
        "publish_screen" => Ok(json!(
            fixtures.publish_screen(&field::<String>(params, "run")?)?
        )),
        "check_takes" => crate::check_takes::check_takes_json(params),
        "close" => {
            fixtures.close(&field::<String>(params, "run")?)?;
            Ok(Value::Null)
        }
        "release" => to_value(fixtures.release(&field::<String>(params, "run")?)?),
        other => Err(format!("Unknown method {other}.")),
    }
}

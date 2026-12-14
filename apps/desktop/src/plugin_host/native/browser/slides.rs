use opencode_plugin_runtime::js::{HostCtx, JsError, JsResult, Val, arg_str, make_bytes};
use serde_json::{Value, json};

mod export;

pub(super) fn script(object: &str, input: &Value) -> Value {
    // packages/plugin-browser/src/rpc.ts: только фиксированная операция, без доступа к API хоста из страницы.
    json!({"objectId":object,"functionDeclaration":include_str!("slides/page.js"),"arguments":[{"value":input}],
        "returnByValue":true,"awaitPromise":true,"allowUnsafeEvalBlockedByCSP":false})
}

pub(super) fn command(input: &str) -> JsResult<(&'static str, Value)> {
    let invalid = || JsError::runtime("Недопустимый запрос слайда");
    if input.len() > 65536 {
        return Err(invalid());
    }
    let data: Value = serde_json::from_str(input).map_err(|_| invalid())?;
    if data["action"] == "capture" {
        let mut clip = json!({});
        for name in ["x", "y", "width", "height", "scale"] {
            let n = data[name]
                .as_f64()
                .filter(|n| (0.0..=16384.0).contains(n))
                .ok_or_else(invalid)?;
            clip[name] = json!(n);
        }
        for axis in ["width", "height"] {
            let pixels = data[axis].as_f64().unwrap() * data["scale"].as_f64().unwrap();
            if !(1.0..=2048.0).contains(&pixels) {
                return Err(invalid());
            }
        }
        return Ok((
            "Page.captureScreenshot",
            json!({"clip":clip,"format":"jpeg","quality":92,"fromSurface":true,"captureBeyondViewport":false}),
        ));
    }
    let object = data["object"].as_str().ok_or_else(invalid)?;
    if data["action"] == "release" {
        return Ok(("Runtime.releaseObject", json!({"objectId":object})));
    }
    Ok(("Runtime.callFunctionOn", script(object, &data)))
}

pub(super) fn register(ctx: &mut HostCtx<'_>, obj: Val) -> JsResult<()> {
    super::builtin_method(ctx, obj, "SlideExport", |ctx, args, _| {
        let input = arg_str(ctx, args, 0)?;
        let Some(bytes) = export::encode(&input) else {
            return Ok(Val::NULL);
        };
        Ok(make_bytes(ctx, &bytes))
    });
    Ok(())
}

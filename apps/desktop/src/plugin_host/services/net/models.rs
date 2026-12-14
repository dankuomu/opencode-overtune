use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use opencode_kit::client::Server;
use serde_json::{Value, json};
use url::Url;

use super::super::json_to_data;
use super::{HostCtx, JsResult, Val, arg_str, async_method, cx};

type Result<T> = std::result::Result<T, &'static str>;

pub(super) fn register(ctx: &mut HostCtx<'_>, obj: Val) -> JsResult<()> {
    async_method(ctx, obj, "SetupModelAsync", |ctx, args, done| {
        let address = arg_str(ctx, args, 0)?;
        let key = arg_str(ctx, args, 1)?;
        let model = arg_str(ctx, args, 2)?;
        let server =
            cx::with_app(|app| app.can_write().then(|| app.live_server_cloned()).flatten())
                .flatten();
        crate::plugin_host::tasks::run(move || {
            let result = server
                .filter(|s| s.is_local())
                .ok_or("localOnly")
                .and_then(|srv| {
                    let url = endpoint(&address)?;
                    if model.is_empty() {
                        discover(&url, &key)
                    } else {
                        save(&srv, &url, &key, &model)
                    }
                });
            done.complete(json_to_data(
                &result.unwrap_or_else(|error| json!({"error": error})),
            ));
        });
        Ok(())
    })
}

fn endpoint(address: &str) -> Result<Url> {
    let url = Url::parse(address).map_err(|_| "badUrl")?;
    let local = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain("localhost")) => true,
        _ => false,
    };
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || address.contains(['{', '}', '\\'])
        || address.len() > 2048
    {
        return Err("badUrl");
    }
    Ok(url)
}

fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 256
        && !model.contains(['{', '}'])
        && !model.chars().any(char::is_control)
        && !matches!(model, "__proto__" | "constructor" | "prototype")
}

fn discover(url: &Url, key: &str) -> Result<Value> {
    let path = format!("{}/models", url.as_str().trim_end_matches('/'));
    let config = net_trust::agent_config_for(&path);
    let config = if url.scheme() == "http" {
        config.proxy(None)
    } else {
        config
    };
    let config = config
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false);
    let agent = net_trust::build_agent(config.build());
    let mut request = agent.get(&path);
    if !key.is_empty() {
        request = request.header("Authorization", format!("Bearer {key}"));
    }
    let mut response = request.call().map_err(|_| "unreachable")?;
    match response.status().as_u16() {
        200 => {}
        401 | 403 => return Err("unauthorized"),
        _ => return Err("unreachable"),
    }
    let body = response
        .body_mut()
        .with_config()
        .limit(2 << 20)
        .read_to_vec()
        .map_err(|_| "unreachable")?;
    let data: Value = serde_json::from_slice(&body).map_err(|_| "noModels")?;
    let models: Vec<_> = data["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v["id"].as_str())
        .filter(|id| valid_model(id))
        .take(256)
        .collect();
    if models.is_empty() {
        return Err("noModels");
    }
    Ok(json!({"models": models}))
}

fn config_path() -> Result<PathBuf> {
    let root = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(crate::dirs::home()).join(".config"));
    if !root.is_absolute() {
        return Err("config");
    }
    Ok(root.join("opencode").join("opencode.json"))
}

fn insert_provider(path: &std::path::Path, base: &str, name: &str, model: &str) -> Result<String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "config")?;
    let previous = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() < 4 << 20 => {
            Some(fs::read(path).map_err(|_| "config")?)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        _ => return Err("config"),
    };
    let mut doc: Value =
        serde_json::from_slice(previous.as_deref().unwrap_or(b"{}")).map_err(|_| "config")?;
    let providers = doc
        .as_object_mut()
        .ok_or("config")?
        .entry("providers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("config")?;
    if providers.iter().any(|(id, provider)| {
        id.starts_with("overtune-")
            && provider["settings"]["baseURL"] == base
            && provider["models"].get(model).is_some()
    }) {
        return Err("duplicate");
    }
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| "config")?;
    let id = format!("overtune-{:x}", u128::from_be_bytes(bytes));
    if providers.contains_key(&id) {
        return Err("config");
    }
    providers.insert(
        id.clone(),
        json!({
            "name": name, "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": base}, "models": {(model): {"name": model}}
        }),
    );
    let tmp = path.with_extension(format!("{id}.tmp"));
    let mut opts = fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp).map_err(|_| "config")?;
    let write = || -> std::io::Result<()> {
        serde_json::to_writer_pretty(&mut file, &doc)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        if let Some(old) = previous {
            if fs::read(path)? != old {
                return Err(std::io::Error::other("Конфигурация изменилась"));
            }
            fs::rename(&tmp, path)
        } else {
            fs::hard_link(&tmp, path)
        }
    };
    let result = write();
    let _ = fs::remove_file(tmp);
    result.map_err(|_| "config")?;
    Ok(id)
}

fn save(srv: &Server, url: &Url, key: &str, model: &str) -> Result<Value> {
    if !valid_model(model) {
        return Err("badModel");
    }
    let path = config_path()?;
    let entries = srv.get("/api/config").map_err(|_| "config")?;
    let global = entries
        .get("data")
        .unwrap_or(&entries)
        .as_array()
        .into_iter()
        .flatten()
        .any(|e| {
            e["type"] == "directory"
                && e["path"].as_str().map(std::path::Path::new) == path.parent()
        });
    if !global {
        return Err("config");
    }
    let base = url.as_str().trim_end_matches('/');
    let name = url.authority();
    let id = insert_provider(&path, base, name, model)?;
    let _ = srv.call("POST", "/api/location/reload", Some(json!({})));
    for _ in 0..15 {
        if let Ok(provider) = srv.get(&format!("/api/provider/{id}"))
            && provider["data"]["settings"]["baseURL"] == base
        {
            if !key.is_empty() {
                srv.connect_key(&id, None, key, None)
                    .map_err(|_| "keyFailed")?;
            }
            return Ok(json!({"id": id}));
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err("reload")
}

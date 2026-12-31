//! Loads the user's login shell environment on macOS/Linux and applies OpenCode Desktop's service
//! environment variables (`packages/desktop/src/main/service/shell-env.ts`,
//! `packages/desktop/src/main/lifecycle/environment.ts:49-60,127-147`).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::OnceLock;
#[cfg(unix)]
use std::time::Duration;

#[cfg(unix)]
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Cached login-shell environment on Unix (probed at most once per process, off the UI thread).
#[cfg(unix)]
static SHELL_ENV: OnceLock<Option<BTreeMap<String, String>>> = OnceLock::new();

/// Set by the AppImage runtime for Desktop itself. Tools that inherit them can mistake Desktop's
/// AppImage for their own (`packages/client/src/service-contender.ts:13-14`, `opencode#67594`).
const APPIMAGE_ENV: &[&str] = &["APPIMAGE", "APPDIR", "ARGV0", "OWD"];

/// Collects inherited UTF-8 environment variables without panicking on non-UTF-8 OS bytes.
fn utf8_env_vars() -> BTreeMap<String, String> {
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

fn strip_appimage_env(env: &mut BTreeMap<String, String>) {
    for key in APPIMAGE_ENV {
        env.remove(*key);
    }
}

/// Builds the full environment map for spawning `opencode serve --service`, matching official
/// Desktop's `preferApplicationEnvironment` + `ensureLoopbackNoProxy` + AppImage env stripping
/// (`packages/desktop/src/main/lifecycle/environment.ts:49-60,136-147`,
/// `packages/client/src/service-contender.ts:13-25`, `opencode#67594`).
pub(super) fn service_env(isolated: bool) -> BTreeMap<String, String> {
    let mut env = utf8_env_vars();
    strip_appimage_env(&mut env);
    #[cfg(unix)]
    if let Some(shell_env) = SHELL_ENV.get_or_init(load_unix_shell_env) {
        apply_unix_shell_env(&mut env, shell_env);
    }
    apply_service_overrides(&mut env, isolated);
    env
}

/// Same as [`service_env`], but on Unix only merges the login-shell environment if it has already
/// been probed so quitting the app never blocks on a shell subprocess.
pub(super) fn cached_service_env(isolated: bool) -> BTreeMap<String, String> {
    let mut env = utf8_env_vars();
    strip_appimage_env(&mut env);
    #[cfg(unix)]
    if let Some(Some(shell_env)) = SHELL_ENV.get() {
        apply_unix_shell_env(&mut env, shell_env);
    }
    apply_service_overrides(&mut env, isolated);
    env
}

#[cfg(unix)]
fn apply_unix_shell_env(env: &mut BTreeMap<String, String>, shell_env: &BTreeMap<String, String>) {
    // Official deletes an inherited XDG_STATE_HOME when the user's shell didn't set one
    // (`environment.ts:53`), unless this run explicitly rooted dirs via RUNE_DIRS_ROOT.
    if !shell_env.contains_key("XDG_STATE_HOME") && !crate::dirs::rooted() {
        env.remove("XDG_STATE_HOME");
    }
    for (k, v) in shell_env {
        env.insert(k.clone(), v.clone());
    }
}

fn apply_service_overrides(env: &mut BTreeMap<String, String>, isolated: bool) {
    env.insert("OPENCODE_EXPERIMENTAL_ICON_DISCOVERY".into(), "true".into());
    env.insert("OPENCODE_EXPERIMENTAL_FILEWATCHER".into(), "true".into());
    env.insert("OPENCODE_CLIENT".into(), "desktop".into());

    if isolated && let Some(data) = crate::dirs::data() {
        env.insert("XDG_STATE_HOME".into(), data.to_string_lossy().into_owned());
    }

    apply_loopback_no_proxy(env);
}

/// Full user environment merged with the cached Unix login-shell environment, for plugin child
/// processes that need the user's shell `PATH` on GUI-launched macOS/Linux apps without sidecar-
/// specific overrides. Returns `None` on Windows or when the login shell probe is unavailable.
pub(super) fn login_env() -> Option<BTreeMap<String, String>> {
    #[cfg(unix)]
    {
        let shell_env = SHELL_ENV.get_or_init(load_unix_shell_env).as_ref()?;
        let mut env = utf8_env_vars();
        strip_appimage_env(&mut env);
        for (k, v) in shell_env {
            env.insert(k.clone(), v.clone());
        }
        Some(env)
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// Merges `127.0.0.1,localhost,::1` into both `NO_PROXY` and `no_proxy`
/// (`packages/desktop/src/main/lifecycle/environment.ts:136-147`).
fn apply_loopback_no_proxy(env: &mut BTreeMap<String, String>) {
    // Entries borrow from `env` until the one joined `String` is built: no per-entry copies.
    let joined = {
        let mut seen: rustc_hash::FxHashSet<&str> = rustc_hash::FxHashSet::default();
        let mut merged: Vec<&str> = Vec::new();
        for source in [
            env.get("NO_PROXY").map(String::as_str).unwrap_or(""),
            env.get("no_proxy").map(String::as_str).unwrap_or(""),
            "127.0.0.1,localhost,::1",
        ] {
            for entry in source.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                if seen.insert(entry) {
                    merged.push(entry);
                }
            }
        }
        merged.join(",")
    };
    env.insert("NO_PROXY".into(), joined.clone());
    env.insert("no_proxy".into(), joined);
}

/// Resolves the CLI's config directory (`packages/desktop/src/main/service/service-options.ts:50-52`,
/// `opencode#70010`): `OPENCODE_CONFIG_DIR`, else `<XDG_CONFIG_HOME || <home>/.config>/opencode`.
fn config_dir_with(var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    if let Some(custom) = var("OPENCODE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(custom));
    }
    let base = var("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| rune::dirs::home_from(&var).map(|home| home.join(".config")))?;
    Some(base.join("opencode"))
}

fn bundled_directory(label: &str, files: &[(&str, &str)]) -> std::io::Result<String> {
    let cache = crate::dirs::cache().ok_or_else(|| std::io::Error::other("Нет каталога кеша"));
    cache.and_then(|dir| write_bundle(dir, label, files)).or_else(|err| {
        let data = crate::dirs::data().ok_or(err)?;
        write_bundle(data.join("bundles"), label, files)
    })
}

fn write_bundle(cache: std::path::PathBuf, label: &str, files: &[(&str, &str)]) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Write;

    std::fs::create_dir_all(&cache)?;
    let mut hash = Sha256::new();
    for (name, contents) in files {
        hash.update(name);
        hash.update(contents);
    }
    let version = cache.join(format!("overtune-{:x}", hash.finalize()));
    let ensure_dir = |path: &std::path::Path| match std::fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && path.symlink_metadata()?.is_dir() => Ok(()),
        Err(e) => Err(e),
    };
    ensure_dir(&version)?;
    let dir = version.join(label);
    ensure_dir(&dir)?;
    for &(name, contents) in files {
        let path = dir.join(name);
        if let Some(parent) = path.parent().filter(|p| *p != dir) {
            ensure_dir(parent)?;
        }
        match path.symlink_metadata() {
            Ok(meta) if !meta.is_file() => return Err(std::io::Error::other("Неверный тип файла в кеше Overtune")),
            Ok(meta) if meta.len() == contents.len() as u64 && std::fs::read(&path)? == contents.as_bytes() => continue,
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).map_err(|err| std::io::Error::other(err.to_string()))?;
        let temp = path.with_extension(format!("{:032x}.tmp", u128::from_le_bytes(nonce)));
        let mut file = std::fs::File::create_new(&temp)?;
        let result = file.write_all(contents.as_bytes()).and_then(|_| file.sync_all());
        drop(file);
        if let Err(err) = result.and_then(|_| std::fs::rename(&temp, &path)) {
            let _ = std::fs::remove_file(&temp);
            return Err(err);
        }
    }
    dir.into_os_string().into_string().map_err(|_| std::io::Error::other("Путь к ресурсам не в UTF-8"))
}

fn configured_plugin(config: &serde_json::Value, id: &str) -> bool {
    config["plugins"].as_array().is_some_and(|plugins| {
        plugins.iter().any(|entry| {
            entry.as_str().or_else(|| entry.get(0)?.as_str()).is_some_and(|spec| {
                let name = spec.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or_default();
                name.split('@').next() == Some(id)
            })
        })
    })
}

/// `packages/core/src/config.ts`: дополняем только окружение дочернего сервиса.
/// Выбор агента принадлежит черновику, а не общему серверу OpenCode.
pub(super) fn apply_overtune_defaults(env: &mut BTreeMap<String, String>) -> Result<(), String> {
    use crate::plugin_host::services::app_meta::strip_jsonc;
    use serde_json::Value;

    let var = |key: &str| super::lookup_env(Some(env), key).filter(|v| !v.is_empty());
    let mut bundled: Value = serde_json::from_str(include_str!("../../../../assets/overtune-agents.json"))
        .expect("Неверный формат встроенных агентов Overtune");
    let profiles = bundled.as_object_mut().unwrap().remove("agents").unwrap().to_string();
    let configured = var("OPENCODE_CONFIG").is_some() || var("OPENCODE_CONFIG_DIR").is_some()
        || config_dir_with(var).is_some_and(|dir| {
            ["opencode.json", "opencode.jsonc", "config.json", "agent", "agents", "mode", "modes"]
                .iter().any(|name| dir.join(name).exists())
        });
    if configured {
        bundled.as_object_mut().unwrap().remove("plugins");
    }
    let mut layer = if let Some(raw) = var("OPENCODE_CONFIG_CONTENT") {
        let invalid = "Overtune: неверный OPENCODE_CONFIG_CONTENT";
        let raw = raw.to_str().ok_or(invalid)?;
        let mut user = serde_json::from_str::<Value>(&strip_jsonc(raw.trim_start_matches('\u{feff}')))
            .map_err(|err| format!("{invalid} ({}:{})", err.line(), err.column()))?;
        let config = user.as_object_mut().ok_or(invalid)?;
        if config.get("agents").is_some_and(|agents| !agents.is_object()) {
            return Err("Overtune: agents должен быть объектом".into());
        }
        user
    } else {
        bundled
    };
    // Legacy user-installed opencode-daily can expose only summary. Never let it mask quota hooks.
    let mut quotas_configured = configured_plugin(&layer, "overtune-quotas");
    let mut messaging_configured = configured_plugin(&layer, "opencode-messaging");
    let files = var("OPENCODE_CONFIG").map(PathBuf::from).into_iter().chain(config_dir_with(var).into_iter().flat_map(|dir| {
        ["opencode.json", "opencode.jsonc", "config.json"].map(|name| dir.join(name))
    }));
    for path in files {
        let Ok(raw) = std::fs::read_to_string(path) else { continue };
        let Ok(config) = serde_json::from_str(&strip_jsonc(raw.trim_start_matches('\u{feff}'))) else { continue };
        quotas_configured |= configured_plugin(&config, "overtune-quotas");
        messaging_configured |= configured_plugin(&config, "opencode-messaging");
    }
    const CONTINUATION: &str = include_str!("../../../../assets/hypertune-continuation.mjs");
    const DECISION: &str = include_str!("../../../../assets/hypertune-decision.mjs");
    const PACKAGE: &str = r#"{"name":"overtune-hypertune","version":"1.0.0","type":"module","exports":{"./server":"./hypertune-continuation.mjs"}}"#;
    if layer.get("plugins").is_none() {
        layer["plugins"] = Value::Array(Vec::new());
    }
    {
        let paths = layer["plugins"].as_array_mut().ok_or("Overtune: plugins должен быть массивом")?;
        let files = [
            ("hypertune-continuation.mjs", CONTINUATION),
            ("hypertune-decision.mjs", DECISION),
            ("profiles.json", &profiles),
            ("package.json", PACKAGE),
        ];
        match bundled_directory("overtune-hypertune", &files) {
            Ok(path) => paths.push(Value::String(path)),
            Err(err) => eprintln!("Overtune: встроенные режимы недоступны: {err}"),
        }
        let quotas = [
            ("server.mjs", include_str!("../../../../../../server-plugins/overtune-quotas/server.mjs")),
            ("package.json", include_str!("../../../../../../server-plugins/overtune-quotas/package.json")),
        ];
        let messaging = [
            ("LICENSE", include_str!("../../../../../../server-plugins/opencode-messaging/LICENSE")),
            ("index.ts", include_str!("../../../../../../server-plugins/opencode-messaging/index.ts")),
            ("lib/envelope.ts", include_str!("../../../../../../server-plugins/opencode-messaging/lib/envelope.ts")),
            ("lib/format.ts", include_str!("../../../../../../server-plugins/opencode-messaging/lib/format.ts")),
            ("lib/policy.ts", include_str!("../../../../../../server-plugins/opencode-messaging/lib/policy.ts")),
            ("lib/rate.ts", include_str!("../../../../../../server-plugins/opencode-messaging/lib/rate.ts")),
            ("lib/transcript.ts", include_str!("../../../../../../server-plugins/opencode-messaging/lib/transcript.ts")),
            ("lib/types.ts", include_str!("../../../../../../server-plugins/opencode-messaging/lib/types.ts")),
            ("package.json", include_str!("../../../../../../server-plugins/opencode-messaging/package.json")),
        ];
        for (name, configured, files) in [
            ("overtune-quotas", quotas_configured, quotas.as_slice()),
            ("opencode-messaging", messaging_configured, messaging.as_slice()),
        ] {
            if !configured {
                match bundled_directory(name, files) {
                    Ok(path) => paths.push(Value::String(path)),
                    Err(err) => eprintln!("Overtune: не удалось подключить {name}: {err}"),
                }
            }
        }
    }
    const ARTIFACTS: &str = include_str!("../../../../../../skills/overtune-artifacts/SKILL.md");
    const CONVERTER: &str = include_str!("../../../../../../skills/overtune-artifacts/scripts/pdf_to_slides.py");
    const FORKS: &str = include_str!("../../../../../../skills/overtune-forks/SKILL.md");
    const SESSIONS: &str = include_str!("../../../../../../skills/overtune-sessions/SKILL.md");
    if layer.get("skills").is_none() {
        layer["skills"] = Value::Array(Vec::new());
    }
    {
        let skills = &mut layer["skills"];
        let paths = match skills {
            Value::Object(options) => options.entry("paths").or_insert_with(|| Value::Array(Vec::new())),
            value => value,
        };
        let paths = paths.as_array_mut().ok_or("Overtune: skills или skills.paths должен быть массивом")?;
        for (name, files) in [
            ("overtune-artifacts", &[("scripts/pdf_to_slides.py", CONVERTER), ("SKILL.md", ARTIFACTS)][..]),
            ("overtune-forks", &[("SKILL.md", FORKS)][..]),
            ("overtune-sessions", &[("SKILL.md", SESSIONS)][..]),
        ] {
            match bundled_directory(name, files) {
                Ok(path) => paths.push(Value::String(path)),
                Err(err) => eprintln!("Overtune: не удалось подключить навык {name}: {err}"),
            }
        }
    }
    env.insert("OPENCODE_CONFIG_CONTENT".into(), layer.to_string());
    Ok(())
}

#[derive(serde::Deserialize)]
struct SavedServiceConfig {
    #[serde(default)]
    env: Option<BTreeMap<String, String>>,
}

/// Reads the environment saved with `opencode service set env` from the CLI's config directory
/// beside `registration`'s filename (`service.json` or `service-local.json`), dropping
/// `XDG_STATE_HOME` so a saved state directory cannot move the registration away from Desktop
/// (`packages/desktop/src/main/service/service-options.ts:36-48`, `opencode#70010`).
pub(super) fn saved_service_env(
    registration: &Path,
    base_env: &BTreeMap<String, String>,
) -> Option<BTreeMap<String, String>> {
    let name = registration.file_name()?;
    let config_dir = config_dir_with(|key| super::lookup_env(Some(base_env), key))?;
    let text = std::fs::read_to_string(config_dir.join(name)).ok()?;
    let mut saved = serde_json::from_str::<SavedServiceConfig>(&text).ok()?.env?;
    // Like the CLI, keep the state directory Desktop looks in: a saved one would move the
    // registration away from it.
    saved.retain(|k, _| {
        !k.is_empty()
            && if cfg!(windows) {
                !k.eq_ignore_ascii_case("XDG_STATE_HOME")
            } else {
                k != "XDG_STATE_HOME"
            }
    });
    Some(saved)
}

/// Merges saved service environment variables into `env` for spawning `opencode serve --service`.
/// Bun reads startup variables such as `NODE_EXTRA_CA_CERTS` only when the process starts, so
/// they must be present in the spawn environment
/// (`packages/desktop/src/main/service/service-options.ts:21-23`).
pub(super) fn apply_saved_service_env(
    env: &mut BTreeMap<String, String>,
    saved: BTreeMap<String, String>,
) {
    for (k, v) in saved {
        #[cfg(windows)]
        env.retain(|existing, _| !existing.eq_ignore_ascii_case(&k));
        env.insert(k, v);
    }
    // Keep loopback bypasses intact if the saved env also overrides NO_PROXY / no_proxy.
    apply_loopback_no_proxy(env);
}

#[cfg(unix)]
fn resolve_user_shell(env_shell: Option<&str>, login_shell: Option<&str>) -> String {
    let env_shell = env_shell.map(str::trim).filter(|s| !s.is_empty());
    let login = login_shell.map(str::trim).filter(|s| !s.is_empty() && *s != "unknown");
    env_shell.or(login).unwrap_or("/bin/sh").to_owned()
}

#[cfg(unix)]
fn is_nushell(shell: &str) -> bool {
    let name = Path::new(shell).file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
    let raw = shell.to_ascii_lowercase();
    name == "nu" || name == "nu.exe" || raw.ends_with("\\nu.exe")
}

#[cfg(unix)]
fn parse_shell_env(out: &[u8]) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for entry in String::from_utf8_lossy(out).split('\0') {
        if entry.is_empty() {
            continue;
        }
        if let Some((k, v)) = entry.split_once('=')
            && !k.is_empty()
        {
            env.insert(k.to_owned(), v.to_owned());
        }
    }
    env
}

#[cfg(unix)]
enum Probe {
    Loaded(BTreeMap<String, String>),
    Timeout,
    Unavailable,
}

#[cfg(unix)]
fn probe_shell(shell: &str, mode: &str) -> Probe {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;

    let mut cmd = Command::new(shell);
    for key in APPIMAGE_ENV {
        cmd.env_remove(key);
    }
    let mut child = match cmd
        .args([mode, "-c", "env -0"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return Probe::Unavailable,
    };
    let Some(stdout) = child.stdout.take() else {
        child.kill().ok();
        child.wait().ok();
        return Probe::Unavailable;
    };
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::Builder::new().name("opencode-shell-env".into()).spawn(move || {
        let mut buf = Vec::new();
        stdout.take(1 << 20).read_to_end(&mut buf).ok();
        tx.send(buf).ok();
    });
    if reader.is_err() {
        child.kill().ok();
        child.wait().ok();
        return Probe::Unavailable;
    }

    let deadline = rune::time::Instant::now() + PROBE_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if rune::time::Instant::now() >= deadline => {
                child.kill().ok();
                child.wait().ok();
                return Probe::Timeout;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                child.kill().ok();
                child.wait().ok();
                return Probe::Unavailable;
            }
        }
    };
    if !status.is_some_and(|s| s.success()) {
        return Probe::Unavailable;
    }
    let out = rx.recv_timeout(Duration::from_millis(250)).unwrap_or_default();
    let env = parse_shell_env(&out);
    if env.is_empty() { Probe::Unavailable } else { Probe::Loaded(env) }
}

/// `loadShellEnv` (`packages/desktop/src/main/service/shell-env.ts:99-129`): tries `-il` first,
/// returns `None` on timeout without falling back, falls back to `-l` on non-zero/error.
#[cfg(unix)]
fn load_unix_shell_env() -> Option<BTreeMap<String, String>> {
    let env_shell = std::env::var_os("SHELL").and_then(|s| s.into_string().ok());
    let login = super::process::login_shell();
    let shell = resolve_user_shell(env_shell.as_deref(), login.as_deref());
    if is_nushell(&shell) {
        return None;
    }
    match probe_shell(&shell, "-il") {
        Probe::Loaded(env) => Some(env),
        Probe::Timeout => None,
        Probe::Unavailable => match probe_shell(&shell, "-l") {
            Probe::Loaded(env) => Some(env),
            Probe::Timeout | Probe::Unavailable => None,
        },
    }
}

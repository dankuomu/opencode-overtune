mod cli;
mod history;
mod machine;
mod transport;
mod view;
use crate::{App, Route, Source, pickers::PickerHost};
pub(crate) use history::restore;
use machine::{Effect, Event, Machine, Phase};
use opencode_kit::model::{Message, Transcript};
use rune::Tx;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::mpsc::TryRecvError,
    time::{Duration, Instant},
};
use transport::{Frame, Worker, provider, providers};
pub(crate) use transport::{Provider, service};
pub(crate) use view::{closing, items, pick, selection};
pub(crate) use view::{dialog, dismiss};

// Visual states for the offline scene browser. Never start the CLI from a fixture.
rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
    ("external-agent-login", |s| s.kernel.slots.get_mut(&STATE).panel=Panel::Login),
    ("external-agent-install", |s| s.kernel.slots.get_mut(&STATE).panel=Panel::Install),
]);
const PREFIX: &str = "external:";
pub(crate) static STATE: opencode_kernel::Slot<State> = opencode_kernel::Slot::new();
#[derive(Default)]
pub(crate) struct State {
    runs: HashMap<String, Run>,
    panel: Panel,
    connecting: String,
    history: history::Store,
}
#[derive(Default)]
enum Panel {
    #[default]
    Hidden,
    Checking,
    Install,
    Login,
    Connected,
    Failed,
    New(String),
    NewModel(String, String),
    Close(String, String),
}
struct Run {
    machine: Machine,
    worker: Worker,
    turn: Option<Turn>,
}
struct Turn {
    message: String,
    reply: String,
    answer: String,
    actions: HashMap<String, Value>,
    checkpoint: Instant,
}
pub(crate) fn local(s: &App) -> bool {
    crate::servers::runtime::active(s).is_sidecar()
        && matches!(&*s.source, Source::Live {server, allow_send:true,..} if server.is_local())
        && s.fixture_run.stage.is_none()
}
fn owner(id: &str) -> Option<&str> {
    id.strip_prefix("ext_")?
        .rsplit_once("_ses_")
        .map(|(id, _)| id)
        .filter(|id| !id.is_empty())
}
pub(crate) fn native(id: &str) -> bool {
    owner(id).is_some()
}
pub(crate) fn available(s: &App) -> bool {
    local(s) && providers(s).next().is_some()
}
pub(crate) fn has_models(s: &App) -> bool {
    local(s) && providers(s).any(|p| !p.account.borrow().models.is_empty())
}

pub(crate) fn model_label(
    s: &App,
    model: &opencode_kit::model::ModelRef,
) -> Option<(String, Option<String>)> {
    let p = provider(s, &model.provider)?;
    let account = p.account.borrow();
    let label = account
        .models
        .iter()
        .find(|(id, _)| id == &model.id)
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| {
            if model.id.is_empty() {
                label("Default", "По умолчанию").into()
            } else {
                model.id.clone()
            }
        });
    Some((label, None))
}
pub(crate) fn append_agents(s: &App, rows: &mut Vec<crate::pickers::Item>) {
    rows.extend(
        providers(s)
            .map(|p| crate::pickers::Item::new(format!("{PREFIX}{}", p.id), p.name.clone())),
    );
}
fn engine(s: &App) -> Option<String> {
    if let Some(id) = active(s) {
        return owner(id).map(str::to_owned);
    }
    if !matches!(*s.route, Route::Draft(_)) {
        return None;
    }
    s.composer_ext
        .pickers
        .selections
        .get(&s.picker_scope())?
        .agent
        .strip_prefix(PREFIX)
        .map(str::to_owned)
}
pub(crate) fn display_name(s: &App, key: &str) -> Option<String> {
    Some(name(s, key.strip_prefix(PREFIX)?))
}
fn name(s: &App, key: &str) -> String {
    provider(s, key)
        .map(|p| p.name.clone())
        .unwrap_or_else(|| key.to_owned())
}
fn active(s: &App) -> Option<&str> {
    match &*s.route {
        Route::Session { id, .. } if native(id) => Some(id),
        _ => None,
    }
}
pub(crate) fn selected(s: &App) -> bool {
    engine(s).is_some()
}
fn close(s: &mut App, id: &str) {
    if let Some(run) = s.kernel.slots.get_mut(&STATE).runs.remove(id) {
        run.worker.close(s);
    }
}
fn launch(
    s: &mut App,
    plugin: &str,
    id: String,
    dir: String,
    session: Option<String>,
    login: bool,
) -> bool {
    if !crate::plugin_host::ensure_plugin_running(s, plugin) {
        return false;
    }
    let Some(p) = provider(s, plugin) else {
        return false;
    };
    close(s, &id);
    let worker = Worker::new(p, dir.clone());
    s.kernel.slots.get_mut(&STATE).runs.insert(
        id,
        Run {
            machine: Machine::new(dir, session, login),
            worker,
            turn: None,
        },
    );
    true
}
pub(crate) fn connect(s: &mut App, plugin: &str, tx: &mut Tx) {
    if !local(s) || provider(s, plugin).is_none() {
        return;
    }
    s.kernel.slots.get_mut(&STATE).connecting = plugin.to_owned();
    check(s, tx, false)
}
fn check(s: &mut App, tx: &mut Tx, login: bool) {
    if !local(s) {
        return;
    }
    let plugin = s.kernel.slots.untracked(&STATE).connecting.clone();
    let dir = s.composer_directory();
    if !std::path::Path::new(&dir).is_absolute() {
        say(
            s,
            "Select a local project first",
            "Сначала выберите локальный проект",
        );
        return;
    }
    s.kernel.slots.get_mut(&STATE).panel = Panel::Checking;
    if !launch(s, &plugin, String::new(), dir, None, login) {
        s.kernel.slots.get_mut(&STATE).panel = Panel::Failed;
    }
    tx.wake_after(Duration::ZERO);
}
fn notify(s: &mut App) {
    crate::plugin_host::server_event(s, "external-agent.changed", &std::sync::Arc::new(json!({})));
}

pub(crate) fn refresh(s: &mut App, plugin: &str, tx: &mut Tx) {
    if !local(s) {
        return;
    }
    let key = format!("status:{plugin}");
    let state = s.kernel.slots.untracked(&STATE);
    if state.runs.contains_key(&key) || state.runs.contains_key("") {
        return;
    }
    let Some(p) = provider(s, plugin) else { return };
    let dir = s.composer_directory();
    if !std::path::Path::new(&dir).is_absolute() {
        return;
    }
    p.account.borrow_mut().refreshed = Some(Instant::now());
    if launch(s, plugin, key, dir, None, false) {
        tx.wake_after(Duration::ZERO);
    }
}

fn status(s: &mut App, id: &str, v: Value) {
    let p = s.kernel.slots.untracked(&STATE).runs[id]
        .worker
        .provider
        .clone();
    let mut a = p.account.borrow_mut();
    if v["type"] == "catalog" {
        if a.models.is_empty() {
            a.models = serde_json::from_value(v["choices"].clone()).unwrap_or_default();
            a.current = v["current"].as_str().unwrap_or_default().to_owned();
            drop(a);
            notify(s);
        }
        return;
    }
    if v["type"] == "disconnected" {
        *a = transport::Account::default();
    } else {
        a.usage = v["groups"].clone();
    }
    a.refreshed = Some(Instant::now());
    drop(a);
    close(s, id);
    notify(s);
}

pub(crate) fn shutdown(s: &mut App) {
    let ids: Vec<_> = s
        .kernel
        .slots
        .untracked(&STATE)
        .runs
        .keys()
        .cloned()
        .collect();
    for id in ids {
        finish(s, &id, Some(label("Interrupted", "Прервано")))
    }
    for id in s
        .kernel
        .slots
        .untracked(&STATE)
        .runs
        .keys()
        .cloned()
        .collect::<Vec<_>>()
    {
        close(s, &id)
    }
}
fn label(en: &'static str, ru: &'static str) -> &'static str {
    if opencode_i18n::locale().id() == "ru" {
        ru
    } else {
        en
    }
}
fn say(s: &mut App, en: &'static str, ru: &'static str) {
    crate::status_toast::say(s, label("External agent", "Внешний агент"), label(en, ru));
}

// packages/desktop/apps/desktop/src/session/inbox/send.rs: keep the
// draft's promotion and local echo, but never enter the OpenCode outbox.
pub(crate) fn submit(s: &mut App, plain: bool, tx: &mut Tx) -> bool {
    let Some(plugin) = engine(s) else {
        return false;
    };
    if provider(s, &plugin).is_none() {
        say(
            s,
            "Agent plugin is disabled. Your draft was kept.",
            "Плагин агента отключён. Черновик сохранён.",
        );
        return true;
    }
    if !local(s)
        || !plain
        || !s.mention_wire().files.is_empty()
        || s.composer_ext.attach.any()
        || s.kernel.slots.get(&crate::quote::QUOTE).any()
        || s.kernel.slots.get(&crate::add_menu::ADD_MENU).shell()
        || s.has_pending_draft_blobs()
        || !crate::session::composer::secrets::capture(s).is_empty()
        || s.composer.text.trim_start().starts_with('/')
    {
        say(
            s,
            "Local text prompts only",
            "Только текст в локальном проекте",
        );
        return true;
    }
    let text = s.composer.text.to_string();
    if text.trim().is_empty() {
        return true;
    }
    let dir = s.composer_directory();
    if !std::path::Path::new(&dir).is_absolute() {
        say(s, "Select a folder", "Выберите папку");
        return true;
    }
    let existing = active(s).map(str::to_owned);
    if existing.is_none() && s.hold_submit(crate::session::inbox::send::SubmitMode::Default) {
        return true;
    }
    let id = existing
        .clone()
        .unwrap_or_else(|| format!("ext_{plugin}_{}", opencode_kit::client::session_id()));
    let state = s.kernel.slots.untracked(&STATE);
    if state.history.loading(&id) {
        say(s, "Loading history", "Загрузка истории");
        return true;
    }
    if let Some(run) = state.runs.get(&id) {
        if run.machine.directory != dir
            || !matches!(run.machine.phase, Phase::Ready)
            || run.turn.is_some()
        {
            say(
                s,
                "Wait for the current operation",
                "Дождитесь окончания операции",
            );
            return true;
        }
    } else {
        let resume = if existing.is_some() {
            let Some(remote) = state.history.resume(&id, &dir) else {
                s.kernel.slots.get_mut(&STATE).panel = Panel::New(format!("{PREFIX}{plugin}"));
                return true;
            };
            Some(remote)
        } else {
            None
        };
        if !launch(s, &plugin, id.clone(), dir.clone(), resume, false) {
            say(s, "Agent unavailable", "Агент недоступен");
            return true;
        }
    }
    if existing.is_none() {
        let selected = s.selection().model;
        if selected.provider == plugin && !selected.id.is_empty() {
            s.kernel
                .slots
                .get_mut(&STATE)
                .runs
                .get_mut(&id)
                .unwrap()
                .machine
                .phase = Phase::Opening(Some(selected.id));
        }
    }
    let message = opencode_kit::client::message_id();
    let reply = opencode_kit::client::message_id();
    if existing.is_none() {
        s.prepare_start(&id, &dir);
        s.pages.mark_exhausted(&id);
        s.open_with(&id, crate::session::meta::open::OpenCommit::KeepMotion, tx);
    }
    let now = *s.now_ms;
    let state = s.kernel.slots.get_mut(&STATE);
    let run = state.runs.get_mut(&id).unwrap();
    state.history.begin(&id, &dir, &text, now);
    run.turn = Some(Turn {
        message: text.clone(),
        reply: reply.clone(),
        answer: String::new(),
        actions: HashMap::new(),
        checkpoint: Instant::now(),
    });
    let ready = matches!(run.machine.phase, Phase::Ready);
    if let Some(i) = s.session_index(&id) {
        s.sessions[i].updated = now;
        if existing.is_none() {
            s.sessions[i].title = text.chars().take(64).collect::<String>().into();
        }
    }
    s.transcripts
        .entry(id.clone())
        .or_insert_with(|| Transcript::new(id.clone(), vec![]))
        .messages
        .push(Message::User {
            id: message.clone(),
            text: text.into(),
        });
    session_view::composer::land(s, &id, &message, "prompt", tx);
    s.composer.clear();
    // Native execution has no server-side Info or inbox to reconcile.
    s.running.insert(id.clone());
    // The Recent plugin listens for prompt admissions. It only needs the ID.
    crate::plugin_host::server_event(
        s,
        "session.prompted",
        &std::sync::Arc::new(json!({"sessionID":id})),
    );
    if let Some(i) = s.session_index(&id) {
        s.sessions[i].busy = opencode_kit::model::OptTimestamp::some(now);
    }
    begin_reply(s, &id, &reply);
    if ready {
        prompt(s, &id)
    }
    tx.wake_after(Duration::ZERO);
    true
}
fn begin_reply(s: &mut App, id: &str, reply: &str) {
    let plugin = owner(id).unwrap_or_default();
    let agent = name(s, plugin);
    s.apply_event("session.step.started",&json!({"sessionID":id,"assistantMessageID":reply,"agent":agent,"model":{"id":agent,"providerID":plugin}}));
    s.apply_event(
        "session.text.started",
        &json!({"sessionID":id,"assistantMessageID":reply,"ordinal":0}),
    );
}
fn prompt(s: &mut App, id: &str) {
    if let Some(t) = s.kernel.slots.untracked(&STATE).runs[id].turn.as_ref() {
        dispatch(s, id, Event::Prompt(t.message.clone()));
    }
}
pub(crate) fn stop(s: &mut App, id: &str) -> bool {
    if !native(id) {
        return false;
    }
    if let Some(run) = s.kernel.slots.untracked(&STATE).runs.get(id) {
        match &run.machine.phase {
            Phase::Permission(p) => {
                dispatch(s, id, Event::Answer(p["id"].clone(), None));
                dispatch(s, id, Event::Cancel);
            }
            Phase::Running => dispatch(s, id, Event::Cancel),
            Phase::Cancelling => {}
            _ => fail(s, id, "cancel"),
        }
    }
    true
}
fn dispatch(s: &mut App, id: &str, event: Event) {
    let Some(run) = s.kernel.slots.get_mut(&STATE).runs.get_mut(id) else {
        return;
    };
    match run.machine.step(event, Instant::now()) {
        Effect::Write(v) => {
            if !s.kernel.slots.untracked(&STATE).runs[id].worker.send(s, v) {
                fail(s, id, "connection")
            }
        }
        Effect::Ready => {
            let p = run.worker.provider.clone();
            {
                let mut account = p.account.borrow_mut();
                account.models.clone_from(&run.machine.models);
                account.current.clone_from(&run.machine.model);
            }
            if id.is_empty() {
                close(s, &format!("status:{}", p.id));
                p.account.borrow_mut().refreshed = None;
                p.account.borrow_mut().usage = Value::Null;
                let state = s.kernel.slots.get_mut(&STATE);
                state.panel = Panel::Connected;
                close(s, id);
            } else {
                let remote = run.machine.session.clone();
                s.kernel.slots.get_mut(&STATE).history.bind(id, remote);
                prompt(s, id);
            }
            notify(s);
        }
        Effect::Update(v) => {
            update(s, id, v);
            let state = s.kernel.slots.get_mut(&STATE);
            if let Some(t) = state.runs.get_mut(id).and_then(|r| r.turn.as_mut())
                && t.checkpoint.elapsed() >= Duration::from_secs(3)
            {
                state.history.checkpoint(id, t, true);
                t.checkpoint = Instant::now();
            }
        }
        Effect::End(stopped) => finish(s, id, stopped.then(|| label("Stopped", "Остановлено"))),
        Effect::Fail(msg) => fail(s, id, msg),
        Effect::None => {}
    }
}
fn update(s: &mut App, id: &str, v: Value) {
    let Some(t) = s
        .kernel
        .slots
        .get_mut(&STATE)
        .runs
        .get_mut(id)
        .and_then(|r| r.turn.as_mut())
    else {
        return;
    };
    match v["type"].as_str() {
        Some("text") => {
            let Some(delta) = v["text"].as_str() else {
                return;
            };
            t.answer.push_str(delta);
            let data =
                json!({"sessionID":id,"assistantMessageID":t.reply,"ordinal":0,"delta":delta});
            s.apply_event("session.text.delta", &data);
        }
        Some("tool") => {
            let Some(key) = v["key"].as_str() else {
                return;
            };
            let first = !t.actions.contains_key(key);
            let call=t.actions.entry(key.to_owned()).or_insert_with(||json!({"sessionID":id,"assistantMessageID":t.reply,"id":key,"name":"external_agent","input":{}}));
            if let Some(title) = v["title"].as_str() {
                call["input"]["title"] = json!(title)
            }
            let output = v["output"].as_str().unwrap_or_default();
            if !output.is_empty() {
                call["content"] = json!([{"type":"text","text":output}]);
            }
            if let Some(status) = v["status"].as_str() {
                call["status"] = json!(status)
            }
            let data = call.clone();
            if first {
                s.apply_event("session.tool.input.started", &data);
                s.apply_event("session.tool.called", &data);
            }
            match v["status"].as_str() {
                Some("completed") => {
                    s.apply_event("session.tool.success", &data);
                }
                Some("failed") => {
                    s.apply_event("session.tool.failed", &data);
                }
                _ => {}
            }
        }
        _ => {}
    }
}
fn finish(s: &mut App, id: &str, error: Option<&str>) {
    let state = s.kernel.slots.get_mut(&STATE);
    let Some(mut t) = state.runs.get_mut(id).and_then(|r| r.turn.take()) else {
        return;
    };
    if let Some(reason) = error {
        t.answer.push_str("\n\n");
        t.answer.push_str(reason)
    }
    state.history.checkpoint(id, &t, false);
    end_reply(s, id, &t.reply, &t.answer);
    s.running.remove(id);
    if let Some(i) = s.session_index(id) {
        s.sessions[i].idle = opencode_kit::model::OptTimestamp::some(*s.now_ms);
    }
}
fn end_reply(s: &mut App, id: &str, reply: &str, text: &str) {
    s.apply_event(
        "session.text.ended",
        &json!({"sessionID":id,"assistantMessageID":reply,"ordinal":0,"text":text}),
    );
    s.apply_event(
        "session.step.ended",
        &json!({"sessionID":id,"assistantMessageID":reply,"finish":"stop"}),
    );
}
fn fail(s: &mut App, id: &str, reason: &str) {
    if id.starts_with("status:") {
        status(
            s,
            id,
            if reason == "missing" {
                json!({"type":"disconnected"})
            } else {
                Value::Null
            },
        );
        return;
    }
    if reason == "login"
        && let Some(run) = s.kernel.slots.untracked(&STATE).runs.get(id)
    {
        *run.worker.provider.account.borrow_mut() = transport::Account::default();
        notify(s);
    }
    let msg = match reason {
        "login" => label("Sign in via Quick Connect", "Войдите через Quick Connect"),
        "readonly" => label(
            "History only. Start a new chat.",
            "Только история. Начните новый чат.",
        ),
        "model" => label(
            "Selected model unavailable. Nothing was sent.",
            "Модель недоступна. Сообщение не отправлено.",
        ),
        "cancel" => label("Stopped", "Остановлено"),
        _ => label(
            "Agent interrupted. Check Quick Connect.",
            "Связь с агентом прервана. Проверьте Quick Connect.",
        ),
    };
    finish(s, id, Some(msg));
    let state = s.kernel.slots.get_mut(&STATE);
    if let Some(plugin) = owner(id) {
        state.connecting = plugin.into()
    }
    close(s, id);
    let state = s.kernel.slots.get_mut(&STATE);
    state.panel = match reason {
        "login" => Panel::Login,
        "missing" | "unsupported" => Panel::Install,
        "readonly" => Panel::New(format!("{PREFIX}{}", state.connecting)),
        _ if id.is_empty() => Panel::Failed,
        _ => return,
    };
}
pub(crate) fn poll(s: &mut App, _now: f64, tx: &mut Tx) -> bool {
    if !local(s) {
        return false;
    }
    let mut dirty = history::poll(s, tx);
    // Never touch the tracked registry on idle ticks.
    if s.kernel.slots.untracked(&STATE).runs.is_empty() {
        return dirty;
    }
    let ids: Vec<_> = s
        .kernel
        .slots
        .untracked(&STATE)
        .runs
        .keys()
        .cloned()
        .collect();
    for id in ids {
        for _ in 0..32 {
            let Some(r) = s.kernel.slots.untracked(&STATE).runs.get(&id) else {
                break;
            };
            if r.machine.deadline.is_some_and(|x| Instant::now() >= x) {
                fail(s, &id, "timeout");
                dirty = true;
                break;
            }
            if !r.worker.current(s) {
                fail(s, &id, "disabled");
                dirty = true;
                break;
            }
            match r.worker.output.try_recv() {
                Ok(Frame::Resolved(Some(program))) => {
                    let kind = if id.starts_with("status:") {
                        "status"
                    } else if matches!(r.machine.phase, Phase::SigningIn) {
                        "login"
                    } else {
                        "open"
                    };
                    let cmd = json!({"type":kind,"program":program,"directory":r.machine.directory,"session":r.machine.session});
                    if !r.worker.send(s, cmd) {
                        fail(s, &id, "connection")
                    }
                }
                Ok(Frame::Resolved(None)) => fail(s, &id, "missing"),
                Ok(Frame::Event(packet)) => match serde_json::from_str::<Value>(&packet) {
                    Ok(v)
                        if id.is_empty()
                            && v["type"] == "signedIn"
                            && matches!(r.machine.phase, Phase::SigningIn) =>
                    {
                        check(s, tx, false)
                    }
                    Ok(v) if id.starts_with("status:") => status(s, &id, v),
                    Ok(v) => dispatch(s, &id, Event::Packet(v)),
                    Err(_) => fail(s, &id, "connection"),
                },
                Err(TryRecvError::Empty) => break,
                _ => dispatch(s, &id, Event::Lost),
            }
            dirty = true;
        }
    }
    if s.kernel
        .slots
        .untracked(&STATE)
        .runs
        .values()
        .any(|r| !matches!(r.machine.phase, Phase::Ready))
    {
        tx.wake_after(Duration::from_millis(32));
    }
    dirty
}

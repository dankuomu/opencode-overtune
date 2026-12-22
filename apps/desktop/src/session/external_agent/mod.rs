mod cli;
mod history;
mod machine;
mod send;
use send::Preparation;
pub(crate) use send::{attachment_input, submit};
pub(crate) use view::settings_button;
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
    discard: rune::TextEdit,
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
    Settings(String),
    Resume(String),
    Compact(String, String),
    Elevate(String, String),
    New(String),
    NewModel(String, String),
    Close(String, String),
}
struct Run {
    machine: Machine,
    worker: Worker,
    turn: Option<Turn>,
    preparation: Preparation,
}
// Use the same per-kind ordinals as the native session stream (status_move.rs).
// Only answer text belongs in the local external-agent history.
#[derive(Default, Clone, Copy, PartialEq)]
enum Block {
    #[default]
    Idle,
    Thinking,
    Answer,
}

#[derive(Default)]
struct Output {
    block: Block,
    thoughts: usize,
    texts: usize,
}
type Boundary = Option<(&'static str, usize)>;
impl Output {
    fn step(&mut self, next: Block) -> [Boundary; 2] {
        if self.block == next {
            return [None, None];
        }
        let end = match self.block {
            Block::Idle => None,
            Block::Thinking => Some(("session.reasoning.ended", self.thoughts - 1)),
            Block::Answer => Some(("session.text.ended", self.texts - 1)),
        };
        self.block = next;
        let start = match next {
            Block::Idle => None,
            Block::Thinking => {
                self.thoughts += 1;
                Some(("session.reasoning.started", self.thoughts - 1))
            }
            Block::Answer => {
                self.texts += 1;
                Some(("session.text.started", self.texts - 1))
            }
        };
        [end, start]
    }
}
fn transition(s: &mut App, id: &str, reply: &str, events: [Boundary; 2]) {
    for (ty, ordinal) in events.into_iter().flatten() {
        s.apply_event(
            ty,
            &json!({"sessionID":id,"assistantMessageID":reply,"ordinal":ordinal}),
        );
    }
}
struct Turn {
    output: Output,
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
            preparation: Preparation::Idle,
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
    if p.account.borrow().blocked {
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
        if a.models.is_empty() || v["refreshed"] == true {
            a.controls = v["controls"].clone();
            a.models = serde_json::from_value(v["choices"].clone()).unwrap_or_default();
            a.current = v["current"].as_str().unwrap_or_default().to_owned();
            drop(a);
            notify(s);
        }
        return;
    }
    if v["type"] == "disconnected" {
        *a = transport::Account::default();
        a.blocked = true;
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

fn begin_reply(s: &mut App, id: &str, reply: &str) {
    let plugin = owner(id).unwrap_or_default();
    let agent = name(s, plugin);
    s.apply_event("session.step.started",&json!({"sessionID":id,"assistantMessageID":reply,"agent":agent,"model":{"id":agent,"providerID":plugin}}));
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
            Phase::Running | Phase::Quiet | Phase::Question(_) => dispatch(s, id, Event::Cancel),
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
                account.blocked = false;
                account.controls.clone_from(&run.machine.controls);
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
                let state = s.kernel.slots.get_mut(&STATE);
                state.history.bind(id, &state.runs[id].machine);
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
        Effect::End(stopped) => {
            let state = s.kernel.slots.get_mut(&STATE);
            state.history.bind(id, &state.runs[id].machine);
            finish(s, id, stopped.then(|| label("Stopped", "Остановлено")));
            crate::plugin_host::server_event(
                s,
                "external-agent.finished",
                &std::sync::Arc::new(json!({})),
            );
        }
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
        Some("text" | "reasoning") => {
            let Some(delta) = v["text"].as_str().filter(|d| !d.is_empty()) else {
                return;
            };
            let thinking = v["type"] == "reasoning";
            if thinking && t.output.block != Block::Thinking && delta.trim().is_empty() {
                return;
            }
            let events = t.output.step(if thinking {
                Block::Thinking
            } else {
                Block::Answer
            });
            let (ty, ordinal) = if thinking {
                ("session.reasoning.delta", t.output.thoughts - 1)
            } else {
                t.answer.push_str(delta);
                ("session.text.delta", t.output.texts - 1)
            };
            let data = json!({"sessionID":id,"assistantMessageID":t.reply,"ordinal":ordinal,"delta":delta});
            if events[1].is_some() {
                transition(s, id, data["assistantMessageID"].as_str().unwrap(), events);
            }
            s.apply_event(ty, &data);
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
            let events = t.output.step(Block::Idle);
            transition(s, id, data["assistantMessageID"].as_str().unwrap(), events);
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
    transition(s, id, &t.reply, t.output.step(Block::Idle));
    if let Some(reason) = error {
        let ordinal = t.output.texts;
        s.apply_event(
            "session.text.started",
            &json!({"sessionID":id,"assistantMessageID":t.reply,"ordinal":ordinal}),
        );
        s.apply_event(
            "session.text.ended",
            &json!({"sessionID":id,"assistantMessageID":t.reply,"ordinal":ordinal,"text":reason}),
        );
    }
    end_reply(s, id, &t.reply);
    s.running.remove(id);
    if let Some(i) = s.session_index(id) {
        s.sessions[i].idle = opencode_kit::model::OptTimestamp::some(*s.now_ms);
    }
}
fn end_reply(s: &mut App, id: &str, reply: &str) {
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
    if matches!(reason, "login" | "forbidden")
        && let Some(run) = s.kernel.slots.untracked(&STATE).runs.get(id)
    {
        let mut account = run.worker.provider.account.borrow_mut();
        *account = transport::Account::default();
        account.blocked = true;
        drop(account);
        notify(s);
    }
    let msg = match reason {
        "forbidden" => label(
            "Access denied. Check your account.",
            "Доступ запрещён. Проверьте аккаунт.",
        ),
        "quota" => label(
            "Quota reached. See Daily Usage.",
            "Квота исчерпана. Откройте статистику.",
        ),
        "protocol" => label("Invalid response from agent.", "Некорректный ответ агента."),
        "timeout" => label("Agent timed out.", "Агент не ответил вовремя."),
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
            "Connection lost. Delivery unconfirmed; check before retrying.",
            "Связь прервана. Отправка не подтверждена. Проверьте результат перед повтором.",
        ),
    };
    let pending = s
        .kernel
        .slots
        .untracked(&STATE)
        .runs
        .get(id)
        .is_some_and(|r| r.turn.is_none());
    if pending && !id.is_empty() {
        crate::status_toast::say(s, label("External agent", "Внешний агент"), msg);
    }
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
        dirty |= send::advance(s, &id, tx);
        if let Some(r) = s.kernel.slots.untracked(&STATE).runs.get(&id) {
            if matches!(r.machine.phase, Phase::Running)
                && r.machine.activity.elapsed() >= Duration::from_secs(120)
            {
                dispatch(s, &id, Event::Quiet);
                if active(s) == Some(&id) {
                    say(
                        s,
                        "No response for two minutes. Use Stop to cancel.",
                        "Нет ответа две минуты. Для отмены нажмите «Стоп».",
                    );
                }
                dirty = true;
                continue;
            }
            if matches!(r.machine.phase, Phase::Ready)
                && matches!(r.preparation, Preparation::Idle)
                && r.turn.is_none()
                && (!native(&id) || r.machine.controls["restore"] == true)
            {
                let idle = r.machine.activity.elapsed();
                if idle >= Duration::from_secs(900) {
                    close(s, &id);
                    dirty = true
                } else {
                    tx.wake_after(Duration::from_secs(900) - idle)
                }
            }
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

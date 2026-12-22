use super::*;
use crate::pickers::{Effort, Item, Kind, PickerItems, Selection};
use opencode_ui::{
    palette::{Pal, kit},
    widgets::{BODY, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal},
};
use rune::{Cx, El, col, text};
use rune_kit::ButtonVariant;

pub(crate) fn selection(s: &App) -> Option<Selection> {
    let id = s.picker_scope();
    let plugin = engine(s)?;
    let current = if active(s).is_some() {
        s.kernel
            .slots
            .get(&STATE)
            .runs
            .get(&id)
            .map(|r| r.machine.model.clone())
            .unwrap_or_else(|| {
                s.kernel.slots.get(&STATE).history.settings(&id)["model"]
                    .as_str()
                    .unwrap_or_default()
                    .into()
            })
    } else {
        s.composer_ext
            .pickers
            .selections
            .get(&id)
            .filter(|v| v.model.provider == plugin)
            .map(|v| v.model.id.clone())
            .unwrap_or_default()
    };
    Some(Selection {
        agent: format!("{PREFIX}{plugin}"),
        model: opencode_kit::model::ModelRef {
            provider: plugin,
            id: current,
            variant: String::new(),
        },
        effort: Effort::Chosen,
    })
}
pub(crate) fn items(s: &App, kind: Kind) -> Option<PickerItems> {
    if matches!(kind, Kind::Agent | Kind::Project) {
        return None;
    }
    if kind != Kind::Model {
        return selected(s).then(PickerItems::empty);
    }
    if !local(s) {
        return None;
    }
    let pk = &s.composer_ext.pickers;
    let query = pk.search.text.trim().to_lowercase();
    let run = active(s).and_then(|id| s.kernel.slots.get(&STATE).runs.get(id));
    let mut list = Vec::new();
    for p in providers(s) {
        if pk.provider_filter.as_ref().is_some_and(|id| id != &p.id) {
            continue;
        }
        let account = p.account.borrow();
        let models = run
            .filter(|r| r.worker.provider.id == p.id && !r.machine.models.is_empty())
            .map_or(&account.models, |r| &r.machine.models);
        for (key, name) in models {
            if !query.is_empty()
                && !format!("{} {name} {key}", p.name)
                    .to_lowercase()
                    .contains(&query)
            {
                continue;
            }
            let mut item = Item::new(format!("{}:{key}", p.id), name.clone());
            item.group = p.id.clone();
            item.heading = p.name.clone();
            list.push(item);
        }
    }
    (!list.is_empty()).then(|| PickerItems::from_vec(list))
}
pub(crate) fn pick(s: &mut App, kind: Kind, key: &str) -> Option<bool> {
    if kind == Kind::Project {
        return None;
    }
    if kind == Kind::Agent {
        let external = key.strip_prefix(PREFIX);
        if external.is_none() && !selected(s) {
            return None;
        }
        if external.is_some_and(|p| !local(s) || provider(s, p).is_none()) {
            return Some(false);
        }
        if matches!(*s.route, Route::Session { .. }) {
            if external != engine(s).as_deref() {
                s.kernel.slots.get_mut(&STATE).panel = Panel::New(key.into());
            }
            return Some(true);
        }
        let scope = s.picker_scope();
        if external.is_none() {
            s.composer_ext.pickers.selections.remove(&scope);
            return None;
        }
        let mut pick = s.selection();
        pick.agent = key.into();
        let p = provider(s, external?)?;
        pick.model.provider = p.id.clone();
        pick.model.id = p.account.borrow().current.clone();
        pick.model.variant.clear();
        s.composer_ext
            .pickers
            .selections
            .insert(scope.clone(), pick);
        s.picker_changed(&scope);
        return Some(true);
    }
    if kind != Kind::Model {
        return selected(s).then_some(false);
    }
    let (plugin, model) = key.split_once(':')?;
    let p = provider(s, plugin);
    if let Route::Session { id, .. } = &*s.route {
        if owner(id) == Some(plugin) {
            let id = id.clone();
            if !local(s) || p.is_none() {
                return Some(false);
            }
            let state = s.kernel.slots.untracked(&STATE);
            if !state.runs.get(&id).is_some_and(|r| {
                matches!(r.machine.phase, Phase::Ready)
                    && matches!(r.preparation, Preparation::Idle)
                    && r.machine.models.iter().any(|(k, _)| k == model)
            }) {
                return Some(false);
            }
            dispatch(s, &id, Event::Model(model.into()));
            return Some(true);
        }
        if native(id) || p.is_some() {
            let title = p.map_or_else(|| model.to_owned(), |p| p.name.clone());
            s.kernel.slots.get_mut(&STATE).panel = Panel::NewModel(key.into(), title);
            return Some(true);
        }
        return None;
    }
    if !matches!(*s.route, Route::Draft(_)) {
        return None;
    }
    let scope = s.picker_scope();
    let Some(p) = p else {
        if selected(s) {
            s.composer_ext.pickers.selections.remove(&scope);
        }
        return None;
    };
    if !local(s) || !p.account.borrow().models.iter().any(|(k, _)| k == model) {
        return Some(false);
    }
    let mut value = s.selection();
    value.agent = format!("{PREFIX}{plugin}");
    value.model.provider = plugin.into();
    value.model.id = model.into();
    value.model.variant.clear();
    value.effort = Effort::Chosen;
    s.composer_ext
        .pickers
        .selections
        .insert(scope.clone(), value);
    if let Some(r) = s.kernel.slots.untracked(&STATE).runs.get(&scope)
        && r.worker.provider.id == plugin
        && matches!(r.machine.phase, Phase::Ready)
        && matches!(r.preparation, Preparation::Idle)
        && r.machine.model != model
    {
        dispatch(s, &scope, Event::Model(model.into()));
    }
    s.picker_changed(&scope);
    Some(true)
}
pub(crate) fn closing(s: &mut App, key: &str) -> bool {
    if s.kernel.slots.untracked(&STATE).runs.is_empty() {
        return false;
    }
    let Some(uid) = s.tab(key).map(|t| t.uid()) else {
        return false;
    };
    let server = crate::servers::runtime::active(s);
    let Some((id, r)) = s
        .kernel
        .slots
        .untracked(&STATE)
        .runs
        .iter()
        .find(|(id, _)| !id.is_empty() && crate::tabs::session_uid_eq(server, id, &uid))
    else {
        return false;
    };
    let id = id.clone();
    if r.turn.is_some() {
        s.kernel.slots.get_mut(&STATE).panel = Panel::Close(id, uid);
        return true;
    }
    close(s, &id);
    false
}
pub(crate) fn settings_button(s: &App, p: &Pal) -> Option<El> {
    let plugin = engine(s)?;
    if !local(s) {
        return None;
    }
    let key = s.picker_scope();
    let state = s.kernel.slots.get(&STATE);
    let run = state.runs.get(&key);
    let provider = provider(s, &plugin)?;
    let account = provider.account.borrow();
    let controls = run.map_or(&account.controls, |r| &r.machine.controls);
    let mut names = Vec::new();
    if run.is_some_and(|r| {
        !matches!(r.machine.phase, Phase::Ready) || !matches!(r.preparation, Preparation::Idle)
    }) {
        names.push("…");
    } else if run.is_some() {
        for k in ["effort", "mode"] {
            let c = &controls[k];
            if let Some(name) = c["options"]
                .as_array()
                .and_then(|options| options.iter().find(|o| o[0] == c["value"]))
                .and_then(|o| o[1].as_str())
            {
                names.push(name)
            }
        }
    }
    let title = if names.is_empty() {
        label("Settings", "Настройки").to_owned()
    } else {
        names.join(" · ")
    };
    let help = run.and_then(|r| r.machine.context).map_or_else(
        || title.clone(),
        |(used, size)| format!("{}: {used} / {size}", label("Context", "Контекст")),
    );
    Some(
        button(title, ButtonVariant::Ghost)
            .on_press(|s: &mut App, tx: &mut Tx| {
                send::prepare(s, tx, Preparation::Settings);
            })
            .build(&kit(p))
            .key("external-settings")
            .help(help)
            .shrink()
            .min_w(0.0),
    )
}
pub(super) fn confirm_compact(s: &mut App) {
    let Some(id) = active(s).map(str::to_owned) else {
        return;
    };
    let st = s.kernel.slots.get_mut(&STATE);
    if let Some(r) = st.runs.get(&id)
        && r.machine.controls["compact"] == true
        && matches!(r.machine.phase, Phase::Ready)
    {
        st.panel = Panel::Compact(id, r.worker.token.clone());
    } else {
        say(
            s,
            "Open the agent settings to check compaction support",
            "Откройте настройки агента для проверки сжатия контекста",
        );
    }
}
fn settings(s: &App, key: &str, actions: &mut Vec<(String, Action)>) -> String {
    let Some(r) = s.kernel.slots.get(&STATE).runs.get(key) else {
        return label("Session closed", "Сессия закрыта").into();
    };
    let m = &r.machine;
    for (k, title) in [
        ("effort", label("Thinking", "Мышление")),
        ("mode", label("Mode", "Режим")),
    ] {
        let c = &m.controls[k];
        for option in c["options"].as_array().into_iter().flatten() {
            let (Some(id), Some(name)) = (option[0].as_str(), option[1].as_str()) else {
                continue;
            };
            let mark = if c["value"] == id { "✓ " } else { "" };
            actions.push((
                format!("{mark}{title} · {name}"),
                Action::Configure(key.into(), r.worker.token.clone(), k.into(), id.into()),
            ));
        }
    }
    if native(key) && m.controls["compact"] == true {
        actions.push((
            label("Compact context…", "Сжать контекст…").into(),
            Action::Compact,
        ))
    }
    let mut message = m
        .models
        .iter()
        .find(|(id, _)| id == &m.model)
        .map_or_else(|| m.model.clone(), |(_, name)| name.clone());
    if let Some((used, size)) = m.context {
        message.push_str(&format!(
            " · {} {used} / {size}",
            label("Context", "Контекст")
        ))
    }
    message
}
fn valid(s: &App, key: &str, token: &str) -> bool {
    local(s)
        && s.picker_scope() == key
        && s.kernel
            .slots
            .untracked(&STATE)
            .runs
            .get(key)
            .is_some_and(|r| {
                r.worker.token == token
                    && matches!(r.machine.phase, Phase::Ready)
                    && matches!(r.preparation, Preparation::Idle)
                    && r.worker.current(s)
            })
}
#[derive(Clone)]
enum Action {
    Resume(String),
    Compact,
    DoCompact(String, String),
    Configure(String, String, String, String),
    Elevated(String, String),
    Form(String, String, Value, usize, Option<String>),
    Dismiss,
    Retry,
    Login,
    Install,
    New(String),
    NewModel(String),
    Close(String, String),
    Reply(String, String, Value, Option<String>),
}
fn act(s: &mut App, tx: &mut Tx, action: &Action) {
    if let Action::Form(id, token, rpc, index, choice) = action {
        if active(s) != Some(id.as_str()) {
            return;
        }
        let Some(r) = s.kernel.slots.get_mut(&STATE).runs.get_mut(id) else {
            return;
        };
        let Phase::Question(form) = &mut r.machine.phase else {
            return;
        };
        if r.worker.token != *token || form.rpc["id"] != *rpc || form.index != *index {
            return;
        }
        if let Some(v) = choice {
            if form.selected.contains(v) {
                form.selected.retain(|x| x != v);
            } else {
                if form.field()["multiple"] != true {
                    form.selected.clear()
                }
                form.selected.push(v.clone());
            }
        } else if let Some(data) = form.advance() {
            dispatch(s, id, Event::Reply(rpc.clone(), data));
        } else if form.index == *index {
            say(s, "Check your answer", "Проверьте ответ");
        }
        tx.instant();
        return;
    }
    if let Action::Reply(id, generation, rpc, option) = action {
        if active(s) == Some(id.as_str())
            && s.kernel
                .slots
                .untracked(&STATE)
                .runs
                .get(id)
                .is_some_and(|r| &r.worker.token == generation)
        {
            if matches!(
                s.kernel.slots.untracked(&STATE).runs[id].machine.phase,
                Phase::Question(_)
            ) {
                dispatch(s, id, Event::Reply(rpc.clone(), Value::Null));
            } else {
                dispatch(s, id, Event::Answer(rpc.clone(), option.clone()));
            }
        }
        return;
    }
    let st = s.kernel.slots.get_mut(&STATE);
    st.panel = Panel::Hidden;
    close(s, "");
    match action {
        Action::Resume(id) if active(s) == Some(id.as_str()) => {
            send::start(s, tx, Preparation::Settings)
        }
        Action::Compact => confirm_compact(s),
        Action::DoCompact(id, token) if valid(s, id, token) => send::compact(s, id, tx),
        Action::Configure(id, token, key, value) if valid(s, id, token) => {
            if key == "mode" && value == "accept-edits" {
                s.kernel.slots.get_mut(&STATE).panel = Panel::Elevate(id.clone(), token.clone());
            } else {
                dispatch(s, id, Event::Configure(key.clone(), value.clone()))
            }
        }
        Action::Elevated(id, token) if valid(s, id, token) => dispatch(
            s,
            id,
            Event::Configure("mode".into(), "accept-edits".into()),
        ),
        Action::Retry => check(s, tx, false),
        Action::Login => check(s, tx, true),
        Action::Install => {
            if let Some(p) = provider(s, &s.kernel.slots.untracked(&STATE).connecting) {
                crate::open_in::open_external(tx, &p.install);
            }
        }
        Action::NewModel(key) => {
            s.new_session(tx);
            if matches!(*s.route, Route::Draft(_)) {
                s.apply_selection_for(Kind::Model, key);
            }
        }
        Action::New(agent) => {
            s.new_session(tx);
            if matches!(*s.route, Route::Draft(_)) {
                s.apply_selection_for(Kind::Agent, agent);
            }
        }
        Action::Close(id, uid) => {
            fail(s, id, "cancel");
            s.close_tab(uid, tx);
        }
        _ => {}
    }
}
fn request(s: &App) -> Option<(&str, &Run, &Value)> {
    let id = active(s)?;
    let st = s.kernel.slots.get(&STATE);
    if !matches!(st.panel, Panel::Hidden) {
        return None;
    }
    let r = st.runs.get(id)?;
    if let Phase::Question(q) = &r.machine.phase {
        return Some((id, r, &q.rpc));
    }
    if let Phase::Permission(p) = &r.machine.phase {
        Some((id, r, p))
    } else {
        None
    }
}
pub(crate) fn dismiss(s: &mut App, tx: &mut Tx) {
    let cancel = request(s)
        .map(|(id, r, p)| Action::Reply(id.into(), r.worker.token.clone(), p["id"].clone(), None))
        .unwrap_or(Action::Dismiss);
    act(s, tx, &cancel);
}
pub(crate) fn dialog(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let state = s.kernel.slots.get(&STATE);
    let plugin = if matches!(
        state.panel,
        Panel::Hidden | Panel::Settings(_) | Panel::Compact(..) | Panel::Elevate(..)
    ) {
        engine(s).unwrap_or_default()
    } else {
        state.connecting.clone()
    };
    let plugin = if plugin.is_empty() && matches!(state.panel, Panel::Login | Panel::Install) {
        providers(s)
            .next()
            .map(|p| p.id.clone())
            .unwrap_or_default()
    } else {
        plugin
    };
    let title = if plugin.is_empty() {
        label("External agent", "Внешний агент").to_owned()
    } else {
        name(s, &plugin)
    };
    let mut input = None;
    let mut actions = vec![];
    let mut cancel = Action::Dismiss;
    let message = match &s.kernel.slots.get(&STATE).panel {
        Panel::Hidden => {
            let Some((id, r, rpc)) = request(s) else {
                return vec![];
            };
            let reply = |v| Action::Reply(id.into(), r.worker.token.clone(), rpc["id"].clone(), v);
            cancel = reply(None);
            if let Phase::Question(form) = &r.machine.phase {
                let f = form.field();
                let action = |choice| {
                    Action::Form(
                        id.into(),
                        r.worker.token.clone(),
                        rpc["id"].clone(),
                        form.index,
                        choice,
                    )
                };
                let choices = f["choices"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                if choices.is_empty() {
                    let key = id.to_owned();
                    let token = r.worker.token.clone();
                    let request = rpc["id"].clone();
                    let index = form.index;
                    input = Some(
                        rune_kit::TextInput::new(&form.input)
                            .label(label("Answer", "Ответ"))
                            .width(None)
                            .on_edit(move |s: &mut App| {
                                let st = s.kernel.slots.get_mut(&STATE);
                                if let Some(run) = st.runs.get_mut(&key)
                                    && run.worker.token == token
                                    && let Phase::Question(q) = &mut run.machine.phase
                                    && q.rpc["id"] == request
                                    && q.index == index
                                {
                                    return &mut q.input;
                                }
                                &mut st.discard
                            })
                            .build(&kit(p))
                            .key(format!("external-question-{index}")),
                    );
                }
                for choice in choices {
                    let Some(value) = choice["id"].as_str() else {
                        continue;
                    };
                    let mark = if form.selected.iter().any(|x| x == value) {
                        "✓ "
                    } else {
                        ""
                    };
                    actions.push((
                        format!("{mark}{}", choice["name"].as_str().unwrap_or(value)),
                        action(Some(value.into())),
                    ));
                }
                let count = rpc["fields"].as_array().map_or(0, Vec::len);
                actions.push((
                    if form.index + 1 < count {
                        label("Next", "Далее")
                    } else {
                        label("Answer", "Ответить")
                    }
                    .into(),
                    action(None),
                ));
                format!(
                    "{}\n{}/{} · {}",
                    rpc["title"].as_str().unwrap_or(""),
                    form.index + 1,
                    count,
                    f["title"].as_str().unwrap_or("")
                )
            } else {
                let params = rpc;
                for option in params["options"].as_array().into_iter().flatten() {
                    if let (Some(key), Some(name)) =
                        (option["id"].as_str(), option["name"].as_str())
                    {
                        actions.push((name.to_owned(), reply(Some(key.into()))));
                    }
                }
                format!(
                    "{}\n{}\n{}",
                    r.machine.directory,
                    params["title"].as_str().unwrap_or(""),
                    params["target"]
                )
            }
        }
        Panel::Resume(id) => {
            actions.push((
                label("Restore context", "Восстановить контекст").into(),
                Action::Resume(id.clone()),
            ));
            label("Restore this conversation using the current CLI account? Check the account first. Your draft will not be sent.","Восстановить этот разговор через текущий аккаунт CLI? Проверьте аккаунт. Черновик не будет отправлен.").into()
        }
        Panel::Settings(key) => settings(s, key, &mut actions),
        Panel::Elevate(key, token) => {
            actions.push((
                label("Allow edits", "Разрешить правки").into(),
                Action::Elevated(key.clone(), token.clone()),
            ));
            label(
                "This agent may edit files without asking again in this session.",
                "В этой сессии агент сможет изменять файлы без повторного подтверждения.",
            )
            .into()
        }
        Panel::Compact(key, token) => {
            actions.push((
                label("Compact", "Сжать").into(),
                Action::DoCompact(key.clone(), token.clone()),
            ));
            label("The agent will summarize earlier turns. This may use quota. Local history stays intact.","Агент сожмёт контекст. Это может расходовать квоту. Локальная история сохранится.").into()
        }
        Panel::Checking => label("Checking connection…", "Проверяю подключение…").into(),
        Panel::Install => {
            actions.push((
                label("Install or update", "Установить или обновить").into(),
                Action::Install,
            ));
            actions.push((
                label("Check again", "Проверить снова").into(),
                Action::Retry,
            ));
            label(
                "Install or update the agent CLI",
                "Установите или обновите CLI агента",
            )
            .into()
        }
        Panel::Login | Panel::Failed => {
            actions.push((
                provider(s, &plugin).map_or_else(
                    || label("Sign in", "Войти").to_owned(),
                    |p| format!("{} {}", label("Sign in with", "Войти через"), p.login),
                ),
                Action::Login,
            ));
            actions.push((
                label("Check again", "Проверить снова").into(),
                Action::Retry,
            ));
            label(
                "Check your project and CLI sign-in.",
                "Проверьте папку проекта и вход в CLI.",
            )
            .into()
        }
        Panel::Connected => label(
            "Connected. Choose this agent in a new chat.",
            "Подключено. Выберите агента в новом чате.",
        )
        .into(),
        Panel::NewModel(key, title) => {
            actions.push((
                label("New chat", "Новый чат").into(),
                Action::NewModel(key.clone()),
            ));
            format!(
                "{} {title}?",
                label(
                    "Keep history here and start a new chat with",
                    "Сохранить историю здесь и открыть новый чат с"
                )
            )
        }
        Panel::New(agent) => {
            actions.push((
                label("New chat", "Новый чат").into(),
                Action::New(agent.clone()),
            ));
            let agent = agent
                .strip_prefix(PREFIX)
                .map(|p| name(s, p))
                .unwrap_or_else(|| agent.clone());
            format!(
                "{} {agent}?",
                label(
                    "Keep history here and start a new chat with",
                    "Сохранить историю здесь и открыть новый чат с"
                )
            )
        }
        Panel::Close(id, uid) => {
            actions.push((
                label("Stop and close", "Остановить и закрыть").into(),
                Action::Close(id.clone(), uid.clone()),
            ));
            label("The agent is still working.", "Агент ещё работает.").into()
        }
    };
    let k = &kit(p);
    let mut body = col()
        .padding(16.0)
        .gap(8.0)
        .w_full()
        .child(
            text(title.clone())
                .font(opencode_ui::dialog::TITLE)
                .color(p.text),
        )
        .child(
            text(message)
                .font(BODY)
                .color(p.muted)
                .wrap_anywhere()
                .w_full(),
        );
    if let Some(field) = input {
        body = body.child(field);
    }
    let cancel_btn = cancel.clone();
    body = body.child(
        button(
            if matches!(state.panel, Panel::Connected) {
                label("Done", "Готово").into()
            } else {
                opencode_i18n::t!("common.cancel")
            },
            ButtonVariant::Neutral,
        )
        .on_press(move |s: &mut App, tx: &mut Tx| act(s, tx, &cancel_btn))
        .build(k)
        .key("external-agent-cancel")
        .autofocus(),
    );
    for (i, (name, action)) in actions.into_iter().enumerate() {
        body = body.child(
            button(name, ButtonVariant::Neutral)
                .on_press(move |s: &mut App, tx: &mut Tx| act(s, tx, &action))
                .build(k)
                .key(format!("external-agent-choice-{i}")),
        );
    }
    let card = dialog_card(p, DialogKind::Form)
        .role("dialog")
        .label(title)
        .modal_tx(true, move |s: &mut App, tx: &mut Tx| act(s, tx, &cancel))
        .child(body);
    sized_modal(
        "external-agent",
        p,
        if matches!(state.panel, Panel::Settings(_) | Panel::Hidden) {
            DialogSize::Large
        } else {
            DialogSize::Normal
        },
        Fit::Content,
        dialog_window(cx, s.effective_zoom()),
        card,
    )
}

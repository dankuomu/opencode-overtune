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
    let current = s
        .kernel
        .slots
        .get(&STATE)
        .runs
        .get(&id)
        .map(|r| r.machine.model.as_str())
        .filter(|v| !v.is_empty())
        .unwrap_or(label("Default", "По умолчанию"));
    Some(Selection {
        agent: format!("{PREFIX}{plugin}"),
        model: opencode_kit::model::ModelRef {
            provider: plugin,
            id: current.into(),
            variant: String::new(),
        },
        effort: Effort::Chosen,
    })
}
pub(crate) fn items(s: &App, kind: Kind) -> Option<PickerItems> {
    if matches!(kind, Kind::Agent | Kind::Project) || !selected(s) {
        return None;
    }
    let mut list = vec![];
    if kind == Kind::Model
        && let Some(run) = active(s).and_then(|id| s.kernel.slots.get(&STATE).runs.get(id))
    {
        for (key, name) in &run.machine.models {
            let mut item = Item::new(format!("{}:{key}", run.worker.provider.id), name.clone());
            item.group = run.worker.provider.id.clone();
            item.heading = run.worker.provider.name.clone();
            list.push(item);
        }
    }
    Some(PickerItems::from_vec(list))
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
        s.composer_ext
            .pickers
            .selections
            .insert(scope.clone(), pick);
        s.picker_changed(&scope);
        return Some(true);
    }
    if !selected(s) {
        return None;
    }
    if kind == Kind::Model
        && let Some(plugin) = engine(s)
        && let Some(model) = key.strip_prefix(&format!("{plugin}:"))
        && let Some(id) = active(s).map(str::to_owned)
    {
        dispatch(s, &id, Event::Model(model.to_owned()));
        return Some(true);
    }
    Some(false)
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
#[derive(Clone)]
enum Action {
    Dismiss,
    Retry,
    Login,
    Install,
    New(String),
    Close(String, String),
    Reply(String, String, Value, Option<String>),
}
fn act(s: &mut App, tx: &mut Tx, action: &Action) {
    if let Action::Reply(id, generation, rpc, option) = action {
        if active(s) == Some(id.as_str())
            && s.kernel
                .slots
                .untracked(&STATE)
                .runs
                .get(id)
                .is_some_and(|r| &r.worker.token == generation)
        {
            dispatch(s, id, Event::Answer(rpc.clone(), option.clone()));
        }
        return;
    }
    let st = s.kernel.slots.get_mut(&STATE);
    st.panel = Panel::Hidden;
    close(s, "");
    match action {
        Action::Retry => check(s, tx, false),
        Action::Login => check(s, tx, true),
        Action::Install => {
            if let Some(p) = provider(s, &s.kernel.slots.untracked(&STATE).connecting) {
                crate::open_in::open_external(tx, &p.install);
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
    let plugin = if matches!(state.panel, Panel::Hidden) {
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
    let mut actions = vec![];
    let mut cancel = Action::Dismiss;
    let message = match &s.kernel.slots.get(&STATE).panel {
        Panel::Hidden => {
            let Some((id, r, rpc)) = request(s) else {
                return vec![];
            };
            let reply = |v| Action::Reply(id.into(), r.worker.token.clone(), rpc["id"].clone(), v);
            cancel = reply(None);
            let params = rpc;
            for option in params["options"].as_array().into_iter().flatten() {
                if let (Some(key), Some(name)) = (option["id"].as_str(), option["name"].as_str()) {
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
    let cancel_btn = cancel.clone();
    body = body.child(
        button(opencode_i18n::t!("common.cancel"), ButtonVariant::Neutral)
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
        DialogSize::Normal,
        Fit::Content,
        dialog_window(cx, s.effective_zoom()),
        card,
    )
}

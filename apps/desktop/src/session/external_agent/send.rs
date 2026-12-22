use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use opencode_kit::model::Attachment;
use std::{
    io::Read,
    sync::mpsc::{self, Receiver},
};

const LIMIT: usize = 10 * 1024 * 1024;

#[derive(PartialEq)]
pub(super) struct Draft {
    raw: String,
    text: String,
    files: Vec<Attachment>,
    paths: Vec<(String, String, String)>,
}
impl Draft {
    fn capture(s: &App) -> Option<Self> {
        let queue = &s.composer_ext.attach;
        let quotes = s.kernel.slots.get(&crate::quote::QUOTE).quotes();
        if queue.files.len() + queue.paths.len() + quotes.len() > 8
            || !queue.context.is_empty()
            || !queue.uploads.is_empty()
            || !s.mention_wire().files.is_empty()
            || s.kernel.slots.get(&crate::add_menu::ADD_MENU).shell()
            || s.has_pending_draft_blobs()
            || !crate::session::composer::secrets::capture(s).is_empty()
            || quotes.iter().any(|q| q.quote().is_none())
        {
            return None;
        }
        let raw = s.composer.text.to_string();
        let text = opencode_kit::quote::model_text(&raw, &quotes);
        let files = queue.files.clone();
        let paths = queue
            .paths
            .iter()
            .map(|p| (p.name.clone(), p.mime.clone(), p.path.clone()))
            .collect();
        Some(Self {
            raw,
            text,
            files,
            paths,
        })
    }
    fn summary(&self) -> String {
        let mut text = self.text.clone();
        for name in self
            .files
            .iter()
            .map(|f| &f.name)
            .chain(self.paths.iter().map(|p| &p.0))
        {
            text.push_str("\n📎 ");
            text.push_str(name);
        }
        text
    }
}
pub(super) enum Preparation {
    Idle,
    Waiting(Draft),
    Packing(Draft, Value, Receiver<Option<Value>>),
    Settings,
}
fn read(path: &str, limit: usize) -> Option<Vec<u8>> {
    let p = std::path::Path::new(path);
    if !p.is_absolute() || !p.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    let f = options.open(p).ok()?;
    let meta = f.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    f.take(limit as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= limit).then_some(bytes)
}
fn pack(
    mut files: Vec<Attachment>,
    paths: Vec<(String, String, String)>,
    controls: Value,
    text: String,
) -> Option<Value> {
    let mut budget = LIMIT.checked_sub(text.len())?;
    for f in &files {
        budget = budget.checked_sub(f.bytes.len())?;
    }
    for (name, mime, path) in paths {
        let bytes = read(&path, budget)?;
        budget = budget.checked_sub(bytes.len())?;
        files.push(Attachment {
            name,
            mime,
            bytes: bytes.into(),
            media: None,
        });
    }
    let mut blocks = Vec::new();
    if !text.trim().is_empty() {
        blocks.push(json!({"type":"text","text":text}));
    }
    for file in files {
        let b = &*file.bytes;
        if file.media.is_some() || b.is_empty() {
            return None;
        }
        let mime = file.mime.as_str();
        if mime.starts_with("image/") {
            if controls["image"] != true || image::guess_format(b).ok()?.to_mime_type() != mime {
                return None;
            }
            blocks.push(json!({"type":"image","mimeType":mime,"data":STANDARD.encode(b)}));
        } else if mime == "application/pdf" {
            if controls["embedded"] != true || !b.starts_with(b"%PDF-") {
                return None;
            }
            let name: String = file
                .name
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '.' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            blocks.push(json!({"type":"resource","resource":{"uri":format!("file:///attachment/{name}"),"mimeType":mime,"blob":STANDARD.encode(b)}}));
        } else if (mime.starts_with("text/")
            || matches!(
                mime,
                "application/json"
                    | "application/xml"
                    | "application/javascript"
                    | "application/yaml"
            ))
            && !b.contains(&0)
        {
            let data = std::str::from_utf8(b).ok()?;
            blocks.push(json!({"type":"text","text":format!("{}:\n{data}",file.name)}));
        } else {
            return None;
        }
    }
    let packet = json!({"type":"prompt","blocks":blocks});
    (packet.to_string().len() < 15 * 1024 * 1024).then_some(packet)
}

pub(crate) fn attachment_input(s: &App) -> Option<session_view::pickers::AttachmentInput> {
    let plugin = engine(s)?;
    let p = provider(s, &plugin)?;
    let a = p.account.borrow();
    let controls = s
        .kernel
        .slots
        .get(&STATE)
        .runs
        .get(&s.picker_scope())
        .map_or(&a.controls, |r| &r.machine.controls);
    Some(session_view::pickers::AttachmentInput {
        image: controls["image"] == true,
        pdf: controls["embedded"] == true,
        audio: false,
    })
}
pub(crate) fn submit(s: &mut App, plain: bool, tx: &mut Tx) -> bool {
    let Some(plugin) = engine(s) else {
        return false;
    };
    if !local(s) || !plain || provider(s, &plugin).is_none() {
        say(
            s,
            "Local agent unavailable. Draft kept.",
            "Локальный агент недоступен. Черновик сохранён.",
        );
        return true;
    }
    let Some(draft) = Draft::capture(s) else {
        say(
            s,
            "Use up to 8 files or quotes. Remove unsupported context.",
            "До 8 файлов или цитат. Уберите неподдерживаемый контекст.",
        );
        return true;
    };
    if draft.text.trim().is_empty() && draft.files.is_empty() && draft.paths.is_empty() {
        return true;
    }
    if draft.raw.trim_start().starts_with('/') {
        if draft.raw.trim() == "/compact" && active(s).is_some() {
            super::view::confirm_compact(s);
        } else {
            say(s, "Unsupported command", "Команда не поддерживается")
        }
        return true;
    }
    if active(s).is_none() && s.hold_submit(crate::session::inbox::send::SubmitMode::Default) {
        return true;
    }
    prepare(s, tx, Preparation::Waiting(draft));
    true
}
pub(super) fn compact(s: &mut App, id: &str, tx: &mut Tx) {
    if active(s) != Some(id)
        || s.session_family_archived(id)
        || s.kernel.slots.untracked(&STATE).runs[id].machine.controls["compact"] != true
    {
        return;
    }
    if s.composer.text.trim() == "/compact" {
        s.composer.clear();
    }
    let reply = opencode_kit::client::message_id();
    let now = *s.now_ms;
    let state = s.kernel.slots.get_mut(&STATE);
    let run = state.runs.get_mut(id).unwrap();
    state
        .history
        .begin(id, &run.machine.directory, "/compact", now);
    run.turn = Some(Turn {
        output: Output::default(),
        message: "/compact".into(),
        reply: reply.clone(),
        answer: String::new(),
        actions: HashMap::new(),
        checkpoint: Instant::now(),
    });
    s.transcripts
        .entry(id.into())
        .or_insert_with(|| Transcript::new(id.into(), vec![]))
        .messages
        .push(Message::User {
            id: opencode_kit::client::message_id(),
            text: "/compact".into(),
        });
    s.running.insert(id.into());
    begin_reply(s, id, &reply);
    dispatch(
        s,
        id,
        Event::Prompt(json!({"type":"prompt","text":"/compact"})),
    );
    tx.wake_after(Duration::ZERO);
}
pub(super) fn prepare(s: &mut App, tx: &mut Tx, next: Preparation) {
    let key = s.picker_scope();
    if native(&key) && !s.kernel.slots.untracked(&STATE).runs.contains_key(&key) {
        s.kernel.slots.get_mut(&STATE).panel = Panel::Resume(key);
        return;
    }
    start(s, tx, next)
}
pub(super) fn start(s: &mut App, tx: &mut Tx, next: Preparation) {
    let Some(plugin) = engine(s) else { return };
    let dir = s.composer_directory();
    let key = s.picker_scope();
    if !local(s) || key.is_empty() || !std::path::Path::new(&dir).is_absolute() {
        say(s, "Select a folder", "Выберите папку");
        return;
    }
    let st = s.kernel.slots.untracked(&STATE);
    if st.history.loading(&key) {
        say(s, "Loading history", "Загрузка истории");
        return;
    }
    let picked = s.selection().model;
    if let Some(r) = st.runs.get(&key) {
        if !matches!(r.machine.phase, Phase::Ready)
            || r.turn.is_some()
            || !matches!(r.preparation, Preparation::Idle)
        {
            say(
                s,
                "Wait for the current operation",
                "Дождитесь окончания операции",
            );
            return;
        }
        if r.machine.directory != dir || r.worker.provider.id != plugin || !r.worker.current(s) {
            close(s, &key);
            say(
                s,
                "Connection changed. Review your draft.",
                "Подключение изменилось. Проверьте черновик.",
            );
            return;
        }
    } else {
        let resume = if native(&key) {
            let Some(id) = st.history.resume(&key, &dir) else {
                s.kernel.slots.get_mut(&STATE).panel = Panel::New(format!("{PREFIX}{plugin}"));
                return;
            };
            Some(id)
        } else {
            None
        };
        let saved = st.history.settings(&key);
        if !launch(s, &plugin, key.clone(), dir, resume, false) {
            say(s, "Agent unavailable", "Агент недоступен");
            return;
        }
        let m = &mut s
            .kernel
            .slots
            .get_mut(&STATE)
            .runs
            .get_mut(&key)
            .unwrap()
            .machine;
        let model = if native(&key) {
            saved["model"].as_str().map(str::to_owned)
        } else {
            Some(picked.id.clone())
        };
        m.phase = Phase::Opening(model.filter(|id| !id.is_empty()));
        for field in ["mode", "effort"] {
            if let Some(v) = saved[field].as_str() {
                // An elevated mode must be explicitly chosen again after reconnect.
                m.restore.push((
                    field.into(),
                    if field == "mode" && v != "plan" {
                        "default".into()
                    } else {
                        v.into()
                    },
                ));
            }
        }
        m.context = serde_json::from_value(saved["context"].clone()).ok();
    }
    let r = s.kernel.slots.get_mut(&STATE).runs.get_mut(&key).unwrap();
    r.preparation = next;
    if matches!(r.machine.phase, Phase::Ready)
        && !native(&key)
        && !picked.id.is_empty()
        && r.machine.model != picked.id
    {
        dispatch(s, &key, Event::Model(picked.id));
    }
    tx.wake_after(Duration::ZERO);
}
pub(super) fn advance(s: &mut App, key: &str, tx: &mut Tx) -> bool {
    let Some(r) = s.kernel.slots.untracked(&STATE).runs.get(key) else {
        return false;
    };
    if matches!(r.preparation, Preparation::Idle) || !matches!(r.machine.phase, Phase::Ready) {
        return false;
    }
    if s.picker_scope() != key
        || engine(s).as_deref() != Some(&r.worker.provider.id)
        || s.composer_directory() != r.machine.directory
        || (native(key) && s.session_family_archived(key))
        || !r.worker.current(s)
    {
        close(s, key);
        return true;
    }
    let r = s.kernel.slots.get_mut(&STATE).runs.get_mut(key).unwrap();
    let (draft, packet) = match std::mem::replace(&mut r.preparation, Preparation::Idle) {
        Preparation::Idle => return false,
        Preparation::Settings => {
            s.kernel.slots.get_mut(&STATE).panel = Panel::Settings(key.into());
            return true;
        }
        Preparation::Waiting(d) => {
            if r.machine.controls["mode"]["value"]
                .as_str()
                .is_some_and(|v| !matches!(v, "default" | "plan" | "accept-edits"))
            {
                say(
                    s,
                    "Select a safer mode first",
                    "Сначала выберите безопасный режим",
                );
                return true;
            }
            let (out, rx) = mpsc::sync_channel(1);
            let (files, paths, controls, text) = (
                d.files.clone(),
                d.paths.clone(),
                r.machine.controls.clone(),
                d.text.clone(),
            );
            let expected = json!([r.machine.model, controls["effort"], controls["mode"]]);
            std::thread::spawn(move || {
                let _ = out.send(pack(files, paths, controls, text));
            });
            r.preparation = Preparation::Packing(d, expected, rx);
            tx.wake_after(Duration::from_millis(20));
            return true;
        }
        Preparation::Packing(d, expected, rx) => match rx.try_recv() {
            Ok(Some(packet)) => {
                if expected
                    != json!([
                        r.machine.model,
                        r.machine.controls["effort"],
                        r.machine.controls["mode"]
                    ])
                {
                    say(
                        s,
                        "Settings changed. Review before sending.",
                        "Настройки изменились. Проверьте их перед отправкой.",
                    );
                    return true;
                }
                (d, packet)
            }
            Err(TryRecvError::Empty) => {
                r.preparation = Preparation::Packing(d, expected, rx);
                tx.wake_after(Duration::from_millis(20));
                return false;
            }
            _ => {
                say(
                    s,
                    "Unsupported file or over 10 MiB. Draft kept.",
                    "Файл не поддерживается или превышено 10 МиБ. Черновик сохранён.",
                );
                return true;
            }
        },
    };
    if Draft::capture(s).as_ref() != Some(&draft)
        || (!native(key)
            && s.selection().model.id != s.kernel.slots.untracked(&STATE).runs[key].machine.model)
    {
        say(
            s,
            "Draft changed. Review before sending.",
            "Черновик изменился. Проверьте перед отправкой.",
        );
        return true;
    }
    let dir = s.composer_directory();
    let existing = active(s).map(str::to_owned);
    let id = if existing.is_some() {
        key.to_owned()
    } else {
        let plugin = engine(s).unwrap();
        let id = format!("ext_{plugin}_{}", opencode_kit::client::session_id());
        let runs = &mut s.kernel.slots.get_mut(&STATE).runs;
        let run = runs.remove(key).unwrap();
        runs.insert(id.clone(), run);
        id
    };
    let text = draft.summary();
    dispatch(s, &id, Event::Prompt(packet));
    if !s.kernel.slots.untracked(&STATE).runs.contains_key(&id) {
        return true;
    }
    let message = opencode_kit::client::message_id();
    opencode_kit::model::set_user_files(&message, std::mem::take(&mut s.composer_ext.attach.files));
    opencode_kit::mention::set_user_path_attachments(
        &message,
        std::mem::take(&mut s.composer_ext.attach.paths),
    );
    s.kernel.slots.get_mut(&crate::quote::QUOTE).take();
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
        output: Output::default(),
        message: text.clone(),
        reply: reply.clone(),
        answer: String::new(),
        actions: HashMap::new(),
        checkpoint: Instant::now(),
    });
    state.history.bind(&id, &run.machine);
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
    tx.wake_after(Duration::ZERO);
    true
}

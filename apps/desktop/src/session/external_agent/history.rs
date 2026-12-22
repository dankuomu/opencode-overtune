use super::*;
use opencode_kit::model::{SessionInfo, intern_agent_opt, intern_directory};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::Path,
    sync::mpsc::{self, Receiver, Sender},
};

#[derive(Clone, Serialize, Deserialize)]
struct Header {
    id: String,
    dir: String,
    title: String,
    created: i64,
    updated: i64,
    remote: Option<String>,
    #[serde(default)]
    settings: Value,
    count: usize,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    question: String,
    answer: String,
    actions: Vec<String>,
}
enum Task {
    Save(Header, Entry),
    Read(Header),
    Metadata(Header),
}
enum Reply {
    Index(Vec<Header>),
    Loaded(String, Vec<Entry>),
    Error,
}
#[derive(Default)]
enum Disk {
    #[default]
    Cold,
    Loading(Sender<Task>, Receiver<Reply>),
    Online(Sender<Task>, Receiver<Reply>),
    Unavailable,
}
#[derive(Default)]
pub(super) struct Store {
    disk: Disk,
    entries: HashMap<String, Header>,
    pending: std::collections::HashSet<String>,
}
fn save(dir: &Path, name: &str, v: &impl Serialize) -> io::Result<()> {
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let tmp = dir.join(opencode_kit::client::message_id());
    let mut f = opts.write(true).create_new(true).open(&tmp)?;
    serde_json::to_writer(&mut f, v)?;
    f.flush()?;
    drop(f);
    fs::rename(tmp, dir.join(name))
}
fn valid(id: &str) -> bool {
    native(id)
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
}
fn disk(dir: &Path, rx: Receiver<Task>, out: Sender<Reply>) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let mut index = vec![];
    for file in fs::read_dir(dir)?.flatten() {
        if !file.file_type()?.is_file() || file.path().extension().is_none_or(|e| e != "meta") {
            continue;
        }
        if let Ok(h) = serde_json::from_reader::<_, Header>(fs::File::open(file.path())?)
            && valid(&h.id)
            && file.file_name().to_str() == Some(&format!("{}.meta", h.id))
        {
            index.push(h);
        }
    }
    index.sort_by_key(|h| h.updated);
    let _ = out.send(Reply::Index(index));
    for cmd in rx {
        match cmd {
            Task::Save(h, t) => {
                save(dir, &format!("{}.{}", h.id, h.count), &t)?;
                save(dir, &format!("{}.meta", h.id), &h)?;
            }
            Task::Metadata(h) => save(dir, &format!("{}.meta", h.id), &h)?,
            Task::Read(h) => {
                let mut turns = vec![];
                for n in 1..=h.count {
                    let f = fs::File::open(dir.join(format!("{}.{n}", h.id)))?;
                    turns.push(serde_json::from_reader(f)?);
                }
                let _ = out.send(Reply::Loaded(h.id, turns));
            }
        }
    }
    Ok(())
}
impl Store {
    pub(super) fn loading(&self, id: &str) -> bool {
        self.pending.contains(id)
    }
    fn send(&self, task: Task) {
        if let Disk::Loading(tx, _) | Disk::Online(tx, _) = &self.disk {
            let _ = tx.send(task);
        }
    }
    pub(super) fn resume(&self, id: &str, dir: &str) -> Option<String> {
        self.entries
            .get(id)
            .filter(|h| h.dir == dir)?
            .remote
            .clone()
    }
    pub(super) fn settings(&self, id: &str) -> Value {
        self.entries
            .get(id)
            .map(|h| h.settings.clone())
            .unwrap_or_default()
    }
    pub(super) fn bind(&mut self, id: &str, m: &Machine) {
        if let Some(h) = self.entries.get_mut(id) {
            h.remote.clone_from(&m.session);
            h.settings = json!({"model":m.model,"effort":m.controls["effort"]["value"],"mode":m.controls["mode"]["value"],"context":m.context});
            let header = h.clone();
            self.send(Task::Metadata(header));
        }
    }
    pub(super) fn begin(&mut self, id: &str, dir: &str, text: &str, now: i64) {
        let h = self.entries.entry(id.into()).or_insert_with(|| Header {
            id: id.into(),
            dir: dir.into(),
            title: text.chars().take(64).collect(),
            created: now,
            updated: now,
            remote: None,
            settings: Value::Null,
            count: 0,
        });
        h.count += 1;
        h.updated = now;
        let h = h.clone();
        self.send(Task::Save(
            h,
            Entry {
                question: text.into(),
                answer: label("Interrupted", "Прервано").into(),
                actions: vec![],
            },
        ));
    }
    pub(super) fn checkpoint(&self, id: &str, t: &Turn, partial: bool) {
        if let Some(h) = self.entries.get(id) {
            let actions = t
                .actions
                .values()
                .filter_map(|v| {
                    Some(format!(
                        "{} · {}",
                        v["input"]["title"].as_str()?,
                        v["status"].as_str().unwrap_or("…")
                    ))
                })
                .collect();
            self.send(Task::Save(
                h.clone(),
                Entry {
                    question: t.message.clone(),
                    answer: if partial {
                        format!("{}\n\n{}", t.answer, label("Interrupted", "Прервано"))
                    } else {
                        t.answer.clone()
                    },
                    actions,
                },
            ));
        }
    }
}
pub(crate) fn restore(s: &mut App, id: &str, tx: &mut Tx) {
    if !local(s) || s.transcripts.contains_key(id) {
        return;
    }
    let store = &mut s.kernel.slots.get_mut(&STATE).history;
    if let Some(h) = store.entries.get(id) {
        store.send(Task::Read(h.clone()));
        store.pending.insert(id.to_owned());
        s.transcripts
            .insert(id.into(), Transcript::new(id.into(), vec![]));
        s.pages.mark_exhausted(id);
        tx.wake_after(Duration::ZERO);
    }
}
pub(super) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    let st = &s.kernel.slots.untracked(&STATE).history;
    let msg = match &st.disk {
        Disk::Cold => {
            let Some(base) = crate::dirs::data() else {
                return false;
            };
            let (send, rx) = mpsc::channel();
            let (out, recv) = mpsc::channel();
            std::thread::spawn(move || {
                if disk(&base.join("external-agents-v1"), rx, out.clone()).is_err() {
                    let _ = out.send(Reply::Error);
                }
            });
            s.kernel.slots.get_mut(&STATE).history.disk = Disk::Loading(send, recv);
            tx.wake_after(Duration::from_millis(50));
            return false;
        }
        Disk::Loading(_, rx) | Disk::Online(_, rx) => {
            if matches!(st.disk, Disk::Loading(..)) || !st.pending.is_empty() {
                tx.wake_after(Duration::from_millis(50))
            }
            match rx.try_recv() {
                Ok(msg) => msg,
                Err(_) => return false,
            }
        }
        Disk::Unavailable => return false,
    };
    match msg {
        Reply::Error => {
            s.kernel.slots.get_mut(&STATE).history.disk = Disk::Unavailable;
            s.kernel.slots.get_mut(&STATE).history.pending.clear();
            say(
                s,
                "Local history unavailable",
                "Локальная история недоступна",
            );
        }
        Reply::Index(rows) => {
            let store = &mut s.kernel.slots.get_mut(&STATE).history;
            if let Disk::Loading(send, recv) = std::mem::take(&mut store.disk) {
                store.disk = Disk::Online(send, recv);
            }
            for h in rows {
                if s.session_index(&h.id).is_none() {
                    let mut info = SessionInfo {
                        id: h.id.as_str().into(),
                        agent: intern_agent_opt(&format!(
                            "{PREFIX}{}",
                            owner(&h.id).unwrap_or_default()
                        )),
                        title: h.title.clone().into(),
                        directory: intern_directory(&h.dir),
                        created: h.created,
                        updated: h.updated,
                        ..Default::default()
                    };
                    info.project = s
                        .project_for_session(&info)
                        .map(|p| opencode_kit::model::intern_project(&p.id))
                        .unwrap_or_default();
                    s.sessions.insert(0, info);
                }
                s.kernel
                    .slots
                    .get_mut(&STATE)
                    .history
                    .entries
                    .entry(h.id.clone())
                    .or_insert(h);
            }
            if let Some(id) = active(s).map(str::to_owned) {
                restore(s, &id, tx)
            }
        }
        Reply::Loaded(id, turns) => {
            s.kernel.slots.get_mut(&STATE).history.pending.remove(&id);
            for t in turns {
                let Some(tr) = s.transcripts.get_mut(&id) else {
                    break;
                };
                tr.messages.push(Message::User {
                    id: opencode_kit::client::message_id(),
                    text: t.question.into(),
                });
                let reply = opencode_kit::client::message_id();
                begin_reply(s, &id, &reply);
                let mut text = t.actions.join("\n");
                if !text.is_empty() {
                    text.push_str("\n\n")
                }
                text.push_str(&t.answer);
                s.apply_event(
                    "session.text.started",
                    &json!({"sessionID":id,"assistantMessageID":reply,"ordinal":0}),
                );
                s.apply_event(
                    "session.text.ended",
                    &json!({"sessionID":id,"assistantMessageID":reply,"ordinal":0,"text":text}),
                );
                end_reply(s, &id, &reply);
            }
        }
    }
    true
}

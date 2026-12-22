use serde_json::{Value, json};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Form {
    pub rpc: Value,
    pub index: usize,
    pub input: rune::TextEdit,
    pub selected: Vec<String>,
    pub content: serde_json::Map<String, Value>,
}
impl Form {
    pub fn field(&self) -> &Value {
        &self.rpc["fields"][self.index]
    }
    pub fn advance(&mut self) -> Option<Value> {
        let f = self.field();
        let key = f["key"].as_str()?.to_owned();
        let (value, n) = if f["choices"].as_array()?.is_empty() {
            (
                json!(self.input.text.to_string()),
                self.input.text.chars().count(),
            )
        } else if f["multiple"] == true {
            (json!(self.selected), self.selected.len())
        } else {
            (json!(self.selected.first()), self.selected.len())
        };
        if n == 0 && f["required"] == true {
            return None;
        }
        if n != 0 {
            if (n as u64) < f["min"].as_u64()? || n as u64 > f["max"].as_u64()? {
                return None;
            }
            self.content.insert(key, value);
        }
        self.index += 1;
        self.input = Default::default();
        self.selected.clear();
        (self.index == self.rpc["fields"].as_array()?.len())
            .then(|| Value::Object(std::mem::take(&mut self.content)))
    }
}
pub(super) enum Phase {
    SigningIn,
    Opening(Option<String>),
    Ready,
    Changing(String),
    Configuring(String, String),
    Question(Box<Form>),
    Running,
    Quiet,
    Permission(Value),
    Cancelling,
    Closed,
}
pub(super) struct Machine {
    pub phase: Phase,
    pub directory: String,
    pub session: Option<String>,
    pub models: Vec<(String, String)>,
    pub model: String,
    pub controls: Value,
    pub context: Option<(u64, u64)>,
    pub activity: Instant,
    efforts: std::collections::HashMap<String, String>,
    pub restore: Vec<(String, String)>,
    pub deadline: Option<Instant>,
}
pub(super) enum Event {
    Packet(Value),
    Prompt(Value),
    Configure(String, String),
    Reply(Value, Value),
    Cancel,
    Answer(Value, Option<String>),
    Model(String),
    Lost,
    Quiet,
}
pub(super) enum Effect {
    Write(Value),
    Update(Value),
    Ready,
    End(bool),
    Fail(&'static str),
    None,
}
impl Machine {
    pub fn new(directory: String, session: Option<String>, login: bool) -> Self {
        Self {
            directory,
            session,
            phase: if login {
                Phase::SigningIn
            } else {
                Phase::Opening(None)
            },
            models: vec![],
            model: String::new(),
            controls: Value::Null,
            context: None,
            activity: Instant::now(),
            efforts: Default::default(),
            restore: vec![],
            deadline: Some(Instant::now() + Duration::from_secs(if login { 180 } else { 40 })),
        }
    }
    fn fail(&mut self, msg: &'static str) -> Effect {
        self.phase = Phase::Closed;
        Effect::Fail(msg)
    }
    pub fn step(&mut self, e: Event, now: Instant) -> Effect {
        use Phase::*;
        self.activity = now;
        if matches!(self.phase, Quiet) && matches!(e, Event::Packet(_)) {
            self.phase = Running;
        }
        let packet = match e {
            Event::Quiet if matches!(self.phase, Running) => {
                self.phase = Quiet;
                return Effect::None;
            }
            Event::Lost => return self.fail("connection"),
            Event::Prompt(packet) if matches!(self.phase, Ready) => {
                self.phase = Running;
                return Effect::Write(packet);
            }
            Event::Configure(key, value) if matches!(self.phase, Ready) => {
                if !self.controls[&key]["options"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|pair| pair[0] == value))
                {
                    return self.fail("model");
                }
                self.phase = Configuring(key.clone(), value.clone());
                self.deadline = Some(now + Duration::from_secs(30));
                return Effect::Write(json!({"type":"configure","key":key,"value":value}));
            }
            Event::Reply(id, content) if matches!(&self.phase,Question(p) if p.rpc["id"]==id) => {
                self.phase = Running;
                return Effect::Write(json!({"type":"reply","id":id,"content":content}));
            }
            Event::Model(id)
                if matches!(self.phase, Ready) && self.models.iter().any(|m| m.0 == id) =>
            {
                if let Some(value) = self.efforts.get(&id) {
                    self.restore.push(("effort".into(), value.clone()));
                }
                self.phase = Changing(id.clone());
                self.deadline = Some(now + Duration::from_secs(30));
                return Effect::Write(json!({"type":"model","model":id}));
            }
            Event::Answer(id, option) if matches!(&self.phase,Permission(p) if p["id"]==id) => {
                self.phase = Running;
                return Effect::Write(json!({"type":"answer","id":id,"option":option}));
            }
            Event::Cancel
                if matches!(self.phase, Running | Quiet | Permission(_) | Question(_)) =>
            {
                self.phase = Cancelling;
                self.deadline = Some(now + Duration::from_secs(5));
                return Effect::Write(json!({"type":"cancel"}));
            }
            Event::Packet(p) => p,
            _ => return Effect::None,
        };
        match packet["type"].as_str() {
            Some("error") => self.fail(match packet["reason"].as_str() {
                Some("login") => "login",
                Some("readonly") => "readonly",
                Some("unsupported") => "unsupported",
                Some("forbidden") => "forbidden",
                Some("quota") => "quota",
                Some("model") => "model",
                Some("protocol") => "protocol",
                _ => "connection",
            }),
            Some("controls") => {
                self.controls = packet["controls"].clone();
                Effect::None
            }
            Some("context") => {
                if let (Some(used), Some(size)) = (packet["used"].as_u64(), packet["size"].as_u64())
                    && size > 0
                {
                    self.context = Some((used, size))
                }
                Effect::None
            }
            Some("question") if matches!(self.phase, Running) && !packet["id"].is_null() => {
                self.phase = Question(Box::new(Form {
                    rpc: packet,
                    ..Default::default()
                }));
                Effect::None
            }
            Some("permission") if matches!(self.phase, Running) && !packet["id"].is_null() => {
                self.phase = Permission(packet);
                Effect::None
            }
            Some("text" | "reasoning" | "tool")
                if matches!(self.phase, Running | Permission(_) | Question(_)) =>
            {
                Effect::Update(packet)
            }
            Some("end")
                if matches!(
                    self.phase,
                    Running | Permission(_) | Question(_) | Cancelling
                ) =>
            {
                let stopped = matches!(self.phase, Cancelling) || packet["stopped"] == true;
                self.phase = Ready;
                self.deadline = None;
                Effect::End(stopped)
            }
            Some("ready" | "models") => {
                if packet["controls"].is_object() {
                    self.controls = packet["controls"].clone();
                }
                let ready = packet["type"] == "ready";
                if ready {
                    if !matches!(self.phase, Opening(_) | Changing(_) | Configuring(_, _)) {
                        return Effect::None;
                    }
                    let Some(id) = packet["session"].as_str().filter(|x| !x.is_empty()) else {
                        return self.fail("connection");
                    };
                    if self.session.as_deref().is_some_and(|s| s != id) {
                        return self.fail("readonly");
                    }
                    self.session = Some(id.into());
                    let current = packet["current"].as_str().unwrap_or_default();
                    match &self.phase {
                        Opening(Some(requested)) if requested != current => {
                            if !packet["choices"]
                                .as_array()
                                .is_some_and(|rows| rows.iter().any(|row| row[0] == *requested))
                            {
                                return self.fail("model");
                            }
                            let model = requested.clone();
                            self.phase = Changing(model.clone());
                            self.deadline = Some(now + Duration::from_secs(30));
                            return Effect::Write(json!({"type":"model","model":model}));
                        }
                        Configuring(key, value)
                            if self.controls[key]["value"] != *value || current != self.model =>
                        {
                            return self.fail("model");
                        }
                        Changing(requested) if requested != current => return self.fail("model"),
                        _ => {}
                    }
                    self.phase = Ready;
                    self.deadline = None;
                }
                self.models = serde_json::from_value(packet["choices"].clone()).unwrap_or_default();
                self.model = packet["current"].as_str().unwrap_or_default().into();
                if ready {
                    while let Some((key, value)) = self.restore.pop() {
                        if self.controls[&key]["value"] != value {
                            return self.step(Event::Configure(key, value), now);
                        }
                    }
                    self.efforts
                        .retain(|id, _| self.models.iter().any(|m| &m.0 == id));
                    if let Some(value) = self.controls["effort"]["value"].as_str() {
                        self.efforts.insert(self.model.clone(), value.into());
                    }
                    Effect::Ready
                } else {
                    Effect::None
                }
            }
            _ => Effect::None,
        }
    }
}

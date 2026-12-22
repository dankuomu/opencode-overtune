use serde_json::{Value, json};
use std::time::{Duration, Instant};

pub(super) enum Phase {
    SigningIn,
    Opening(Option<String>),
    Ready,
    Changing(String),
    Running,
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
    pub deadline: Option<Instant>,
}
pub(super) enum Event {
    Packet(Value),
    Prompt(String),
    Cancel,
    Answer(Value, Option<String>),
    Model(String),
    Lost,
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
            deadline: Some(Instant::now() + Duration::from_secs(if login { 180 } else { 40 })),
        }
    }
    fn fail(&mut self, msg: &'static str) -> Effect {
        self.phase = Phase::Closed;
        Effect::Fail(msg)
    }
    pub fn step(&mut self, e: Event, now: Instant) -> Effect {
        use Phase::*;
        let packet = match e {
            Event::Lost => return self.fail("connection"),
            Event::Prompt(text) if matches!(self.phase, Ready) => {
                self.phase = Running;
                return Effect::Write(json!({"type":"prompt","text":text}));
            }
            Event::Model(id)
                if matches!(self.phase, Ready) && self.models.iter().any(|m| m.0 == id) =>
            {
                self.phase = Changing(id.clone());
                self.deadline = Some(now + Duration::from_secs(30));
                return Effect::Write(json!({"type":"model","model":id}));
            }
            Event::Answer(id, option) if matches!(&self.phase,Permission(p) if p["id"]==id) => {
                self.phase = Running;
                return Effect::Write(json!({"type":"answer","id":id,"option":option}));
            }
            Event::Cancel if matches!(self.phase, Running | Permission(_)) => {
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
                _ => "connection",
            }),
            Some("permission") if matches!(self.phase, Running) && !packet["id"].is_null() => {
                self.phase = Permission(packet);
                Effect::None
            }
            Some("text" | "tool") if matches!(self.phase, Running | Permission(_)) => {
                Effect::Update(packet)
            }
            Some("end") if matches!(self.phase, Running | Permission(_) | Cancelling) => {
                let stopped = matches!(self.phase, Cancelling) || packet["stopped"] == true;
                self.phase = Ready;
                self.deadline = None;
                Effect::End(stopped)
            }
            Some("ready" | "models") => {
                let ready = packet["type"] == "ready";
                if ready {
                    if !matches!(self.phase, Opening(_) | Changing(_)) {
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
                        Changing(requested) if requested != current => return self.fail("model"),
                        _ => {}
                    }
                    self.phase = Ready;
                    self.deadline = None;
                }
                self.models = serde_json::from_value(packet["choices"].clone()).unwrap_or_default();
                self.model = packet["current"].as_str().unwrap_or_default().into();
                if ready { Effect::Ready } else { Effect::None }
            }
            _ => Effect::None,
        }
    }
}

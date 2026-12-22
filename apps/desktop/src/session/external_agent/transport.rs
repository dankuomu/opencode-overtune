// Window-local capability: each plugin VM can address only tokens issued to it.
// Process lifetime and command framing belong to the plugin, not the composer.
use super::{App, Value, json};
use crate::plugin_host::{self, cx, services::*, vm::Vmx};
use std::{
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    sync::mpsc::{self, Receiver, SyncSender},
};

pub(crate) struct Provider {
    pub id: String,
    pub name: String,
    pub program: String,
    pub install: String,
    pub login: String,
    pub(super) account: RefCell<Account>,
    callback: JsFn,
    channels: RefCell<HashMap<String, SyncSender<Frame>>>,
}

#[derive(Default)]
pub(super) struct Account {
    pub models: Vec<(String, String)>,
    pub current: String,
    pub controls: Value,
    pub blocked: bool,
    pub usage: Value,
    pub refreshed: Option<std::time::Instant>,
}

pub(crate) fn service(ctx: &mut HostCtx<'_>, vmx: &Rc<Vmx>, obj: Val) -> JsResult<()> {
    if vmx.half.kind != plugin_host::plugin::Kind::Window || !vmx.half.is_builtin(&vmx.half.id) {
        return Err(JsError::runtime(
            "ExternalAgent requires a bundled window plugin",
        ));
    }
    method(ctx, obj, "Available", |ctx, args| {
        let id = arg_str(ctx, args, 0)?;
        with_app("ExternalAgent.Available", |s| {
            Ok(Val::from(super::local(s) && provider(s, &id).is_some()))
        })
    });
    let reader = vmx.clone();
    method(ctx, obj, "Snapshot", move |ctx, args| {
        let id = arg_str(ctx, args, 0)?;
        let force = arg_opt_bool(args, 1)?.unwrap_or(false);
        with_app("ExternalAgent.Snapshot", |s| {
            if !super::local(s) {
                return Ok(Val::UNDEFINED);
            }
            let Some(p) = provider(s, &id) else {
                return Ok(Val::UNDEFINED);
            };
            let account = p.account.borrow();
            if !account.blocked
                && account
                    .refreshed
                    .is_none_or(|t| t.elapsed().as_secs() >= if force { 15 } else { 300 })
            {
                cx::ask(
                    &reader.half.id,
                    cx::Request::RunCommand {
                        id: "external-agent.refresh".into(),
                        input: Some(id),
                    },
                );
            }
            if account.models.is_empty() {
                return Ok(Val::UNDEFINED);
            }
            Ok(json_to_val(ctx, &json!({"groups":account.usage})))
        })
    });
    let owner = vmx.clone();
    method(ctx, obj, "Register", move |ctx, args| {
        let callback = arg_fn(ctx, args, 4)?;
        let program = arg_str(ctx, args, 1)?;
        let install = arg_str(ctx, args, 2)?;
        if program.is_empty()
            || !program
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            || !install.starts_with("https://")
        {
            return Err(JsError::runtime(
                "Expected executable basename and HTTPS installation URL",
            ));
        }
        let registration = Provider {
            id: owner.half.id.to_string(),
            name: arg_str(ctx, args, 0)?,
            program,
            install,
            login: arg_str(ctx, args, 3)?,
            account: RefCell::default(),
            callback,
            channels: RefCell::default(),
        };
        *owner.half.external_agent.borrow_mut() = Some(Rc::new(registration));
        Ok(Val::UNDEFINED)
    });
    let owner = vmx.clone();
    method(ctx, obj, "Connect", move |_, _| {
        cx::ask(
            &owner.half.id,
            cx::Request::RunCommand {
                id: "external-agent.connect".into(),
                input: None,
            },
        );
        Ok(Val::UNDEFINED)
    });
    let owner = vmx.clone();
    method(ctx, obj, "Emit", move |ctx, args| {
        let token = arg_str(ctx, args, 0)?;
        let packet = arg_str(ctx, args, 1)?;
        let registration = owner.half.external_agent.borrow();
        let Some(p) = registration
            .as_ref()
            .filter(|p| p.callback.vm_id() == owner.vm.get())
        else {
            return Ok(Val::from(false));
        };
        let mut channels = p.channels.borrow_mut();
        let Some(tx) = channels.get(&token) else {
            return Ok(Val::from(false));
        };
        let ok = packet.len() <= 256 * 1024 && tx.try_send(Frame::Event(packet)).is_ok();
        if !ok {
            channels.remove(&token);
        }
        Ok(Val::from(ok))
    });
    Ok(())
}

pub(super) fn providers(s: &App) -> impl Iterator<Item = Rc<Provider>> + '_ {
    s.plugins
        .listed()
        .filter_map(|(_, p)| p.half.external_agent.borrow().clone())
}
pub(super) fn provider(s: &App, id: &str) -> Option<Rc<Provider>> {
    providers(s).find(|p| p.id == id)
}
pub(super) enum Frame {
    Resolved(Option<String>),
    Event(String),
}
pub(super) struct Worker {
    pub provider: Rc<Provider>,
    pub output: Receiver<Frame>,
    pub token: String,
}
impl Worker {
    pub fn new(provider: Rc<Provider>, dir: String) -> Self {
        let token = opencode_kit::client::message_id();
        let (out, output) = mpsc::sync_channel(128);
        provider
            .channels
            .borrow_mut()
            .insert(token.clone(), out.clone());
        let name = provider.program.clone();
        std::thread::spawn(move || {
            let path = super::cli::discover(std::path::Path::new(&dir), &name);
            let _ = out.send(Frame::Resolved(path));
        });
        Self {
            provider,
            output,
            token,
        }
    }
    pub fn current(&self, s: &App) -> bool {
        s.plugins.running().any(|(_, p)| {
            p.manifest.id == self.provider.id
                && p.half.adopted_vm.get() == Some(self.provider.callback.vm_id())
                && p.half
                    .external_agent
                    .borrow()
                    .as_ref()
                    .is_some_and(|r| Rc::ptr_eq(r, &self.provider))
        })
    }
    pub fn send(&self, s: &App, command: Value) -> bool {
        let Some(script) = s.plugins.running().find_map(|(_, p)| {
            (p.manifest.id == self.provider.id)
                .then(|| p.adopted_script())
                .flatten()
        }) else {
            return false;
        };
        if script.vm_id() != Some(self.provider.callback.vm_id()) {
            return false;
        }
        let args = [
            Data::String(self.token.clone()),
            Data::String(command.to_string()),
        ];
        cx::enter(s, || {
            script
                .spawn_fn(&self.provider.callback, &args, None)
                .is_ok()
        })
    }
    pub fn close(&self, s: &App) {
        self.send(s, json!({"type":"close"}));
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.provider.channels.borrow_mut().remove(&self.token);
    }
}

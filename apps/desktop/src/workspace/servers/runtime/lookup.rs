use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use rune::Tracked;

use super::{Half, active, signed_out};
use crate::{App, Route, Source};

fn parked_half<'a>(s: &'a App, key: &ServerKey) -> Option<&'a Half> {
    s.checkout.slot.parked.iter().find(|(k, ..)| k == key).map(|(_, _, h)| h)
}

/// Resolves the canonical `ServerKey` that owns session `sid` across the checked-out server and
/// parked servers' snapshots (returns `None` when `sid` is unknown to the window).
pub fn server_for_session(s: &App, sid: &str) -> Option<ServerKey> {
    if let Some(tab) = s.tabs.iter().find(|t| t.id == sid && t.kind == crate::tabs::TabKind::Session) {
        return Some(tab.server.clone());
    }
    if s.session(sid).is_some() {
        return Some(active(s).clone());
    }
    s.checkout.state.snaps.iter().find_map(|((key, id), snap)| (id == sid && snap.known).then(|| key.clone()))
}

/// Resolves the [`ServerKey`] that owns session `sid` (checking open tabs, active route, active
/// store, and parked server stores — never silently substituting `active` for a parked session).
pub(crate) fn session_server_key(s: &App, sid: &str) -> Option<ServerKey> {
    if let Some(key) = server_for_session(s, sid) {
        return Some(key);
    }
    if let Route::Session { id, server } = &*s.route && id == sid {
        return Some(server.clone());
    }
    let _ = &*s.checkout.state;
    if s.sessions.iter().any(|x| x.id == sid) {
        return Some(s.checkout.slot.active.clone());
    }
    s.checkout.slot.parked.iter().find(|(_, _, h)| Tracked::untracked(&h.store).has_session(sid)).map(|(k, ..)| k.clone())
}

/// Returns the live [`Server`] handle for `key` if checked out or parked and not signed out.
pub(crate) fn live_server_for_key(s: &App, key: &ServerKey) -> Option<Server> {
    if signed_out(key) {
        return None;
    }
    let _ = &*s.checkout.state;
    let source = if *key == s.checkout.slot.active { &*s.source } else { &*parked_half(s, key)?.source };
    match source {
        Source::Live { server, .. } => Some(server.clone()),
        _ => None,
    }
}

pub(crate) fn default_agent<'a>(s: &'a App, key: &ServerKey) -> Option<&'a str> {
    let catalog = if *key == s.checkout.slot.active {
        Tracked::untracked(&s.composer_ext.pickers.catalog)
    } else {
        Tracked::untracked(&parked_half(s, key)?.pickers)
    };
    catalog.agents.first().map(String::as_str)
}

/// Reads a parked server's `sessions` and `running` without swapping checkouts or subscribing.
pub(crate) fn with_parked_session_data<R>(
    s: &App,
    key: &ServerKey,
    f: impl FnOnce(&[opencode_kit::model::SessionInfo], &std::collections::HashSet<String>) -> R,
) -> Option<R> {
    parked_half(s, key).and_then(|half| Tracked::untracked(&half.store).with_server_data(f))
}

/// Reads a parked server's browser-RPC activity cells (`synced`, `running`, `inboxes`, `pending`,
/// `requests`) without swapping checkouts or subscribing.
pub(crate) fn with_parked_browser_rpc_data<R>(
    s: &App,
    key: &ServerKey,
    f: impl FnOnce(
        bool,
        &std::collections::HashSet<String>,
        &std::collections::HashMap<String, opencode_kit::model::Inbox>,
        &[opencode_kit::model::Pending],
        &std::collections::HashSet<(String, String)>,
    ) -> R,
) -> Option<R> {
    parked_half(s, key).and_then(|half| Tracked::untracked(&half.store).with_browser_rpc_data(f))
}

/// True when any server half other than `except` still targets `base`.
pub(crate) fn other_server_uses_base(s: &App, except: &ServerKey, base: &str) -> bool {
    let slot = &s.checkout.slot;
    (slot.active != *except && slot.meta.base == base)
        || slot.parked.iter().any(|(k, meta, _)| k != except && meta.base == base)
}

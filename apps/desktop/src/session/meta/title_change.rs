//! A session's title changing under you (the server's rename a few seconds into a turn, or the
//! generated title arriving): the header uses the shared [`session_view::title`] reveal, and
//! native tab titles reveal grapheme-by-grapheme through an explicit arrival state machine.
//!
//! The story is Header › Title change: R replays, T renames back and forth.

use std::time::Duration;

use opencode_kernel::Slot;
use opencode_kit::servers::ServerKey;
use rune::{Edge, Spring, SpringPair, Transition, Tx};

use crate::App;

pub use session_view::title::title;

/// Arrival reveal duration in seconds (official `title-shimmer` uses 450 ms).
pub const REVEAL_SECS: f64 = 0.45;
const FRAME_SECS: f64 = 1.0 / 60.0;

/// Per-window tab-title arrival animations. Registered by `SessionMenuFeature`.
pub(crate) static ARRIVALS: Slot<TitleArrivals> = Slot::new_untracked_mut();

/// Explicit arrival state: settled titles are not stored; only active reveals are kept.
#[derive(Default)]
pub(crate) enum TitleArrivals {
    #[default]
    Idle,
    Revealing(Vec<Reveal>),
}

pub(crate) struct Reveal {
    uid: String,
    title: String,
    /// Clock seconds when this reveal started; valid only while the variant is `Revealing`.
    started: f64,
}

enum Event {
    TitleChanged { uid: String, title: String },
    Tick,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Effects {
    None,
    Redraw,
    RedrawAndWake,
}

/// Advances the tab-title arrival state. Title changes are pushed only for tabs whose session
/// title changed; a tick only touches the currently revealing entries.
fn step(state: &mut TitleArrivals, event: Event, now: f64, reduced_motion: bool) -> Effects {
    match event {
        Event::TitleChanged { uid, title } => {
            if reduced_motion {
                let TitleArrivals::Revealing(entries) = state else { return Effects::None };
                let before = entries.len();
                entries.retain(|entry| entry.uid != uid);
                let removed = entries.len() != before;
                let empty = entries.is_empty();
                if empty { *state = TitleArrivals::Idle; }
                return if removed { Effects::Redraw } else { Effects::None };
            }
            match state {
                TitleArrivals::Idle => {
                    *state = TitleArrivals::Revealing(vec![Reveal { uid, title, started: now }]);
                    Effects::RedrawAndWake
                }
                TitleArrivals::Revealing(entries) => {
                    if let Some(entry) = entries.iter_mut().find(|entry| entry.uid == uid) {
                        if entry.title == title { return Effects::None; }
                        entry.title = title;
                        entry.started = now;
                    } else {
                        entries.push(Reveal { uid, title, started: now });
                    }
                    Effects::RedrawAndWake
                }
            }
        }
        Event::Tick => {
            if reduced_motion {
                return if matches!(&*state, TitleArrivals::Revealing(_)) {
                    *state = TitleArrivals::Idle;
                    Effects::Redraw
                } else {
                    Effects::None
                };
            }
            let TitleArrivals::Revealing(entries) = state else { return Effects::None };
            let before = entries.len();
            entries.retain(|entry| now - entry.started < REVEAL_SECS);
            let left = entries.len();
            if left == 0 {
                *state = TitleArrivals::Idle;
                return if before != 0 { Effects::Redraw } else { Effects::None };
            }
            Effects::RedrawAndWake
        }
    }
}

/// Shared title arrival transition for host-rendered rows that can key their text node by title.
/// The text keeps its full laid-out width; only the arriving glyphs wipe/fade in.
pub(crate) fn title_transition(reduced_motion: bool) -> Transition {
    if reduced_motion {
        return Transition::none();
    }
    let spring = Spring::new(session_view::title::TITLE_SPEED, 0.0);
    Transition::reveal(Edge::Top)
        .combined(Transition::blur_replace())
        .springs(SpringPair::new(spring, Spring::new(spring.duration * 0.8, 0.0)))
}

fn run_effects(s: &mut App, tx: &mut Tx, effects: Effects) -> bool {
    match effects {
        Effects::None => false,
        Effects::Redraw => {
            s.kernel.slots.touch(&ARRIVALS);
            true
        }
        Effects::RedrawAndWake => {
            s.kernel.slots.touch(&ARRIVALS);
            tx.wake_after(Duration::from_secs_f64(FRAME_SECS));
            true
        }
    }
}

/// Runs once per tick: idle costs one enum check, and only an active reveal touches the slot.
pub(crate) fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let effects = {
        let state = s.kernel.slots.get_or_default_mut_untracked(&ARRIVALS);
        if matches!(&*state, TitleArrivals::Idle) { return false; }
        let reduced_motion = *s.appearance_state.reduced_motion;
        step(state, Event::Tick, now, reduced_motion)
    };
    run_effects(s, tx, effects)
}

fn reveal(s: &mut App, uid: String, title: String, tx: &mut Tx) {
    let now = *s.clock;
    let reduced_motion = *s.appearance_state.reduced_motion;
    let effects = {
        let state = s.kernel.slots.get_or_default_mut_untracked(&ARRIVALS);
        step(state, Event::TitleChanged { uid, title }, now, reduced_motion)
    };
    run_effects(s, tx, effects);
}

fn notify_tabs(s: &mut App, server: &ServerKey, id: &str, title: String, tx: &mut Tx) {
    let targets: Vec<String> = rune::Tracked::untracked(&s.tabs)
        .iter()
        .filter(|tab| !tab.is_draft() && tab.server == *server && tab.id.as_str() == id)
        .map(crate::tabs::Tab::uid)
        .collect();
    for uid in targets {
        reveal(s, uid, title.clone(), tx);
    }
}

/// Notifies the arrival state after a session's title changed (raw old/new titles compared in
/// display form). Only matching open tabs are notified, and their display title is computed
/// once without scanning every tab.
pub(crate) fn session_title_changed(
    s: &mut App,
    server: &ServerKey,
    id: &str,
    old_title: &str,
    new_title: &str,
    tx: &mut Tx,
) {
    let old = crate::view::tab_strip::title_text(old_title);
    let new = crate::view::tab_strip::title_text(new_title);
    if old == new { return; }
    notify_tabs(s, server, id, new.into_owned(), tx);
}

/// Notifies the arrival state when the caller already established that a session title changed.
pub(crate) fn session_title_updated(
    s: &mut App,
    server: &ServerKey,
    id: &str,
    new_title: &str,
    tx: &mut Tx,
) {
    let title = crate::view::tab_strip::title_text(new_title).into_owned();
    notify_tabs(s, server, id, title, tx);
}

/// The title a tab shows now: the final title once settled, or its eased grapheme prefix while
/// the arrival reveal runs. The tab's accessible label carries the final title throughout.
pub(crate) fn display_title(s: &App, uid: &str, title: &str) -> String {
    let TitleArrivals::Revealing(entries) = s.kernel.slots.get(&ARRIVALS) else {
        return title.to_owned();
    };
    if *s.appearance_state.reduced_motion {
        return title.to_owned();
    }
    let Some(entry) = entries.iter().find(|entry| entry.uid.as_str() == uid) else {
        return title.to_owned();
    };
    if entry.title != title {
        return title.to_owned();
    }
    let elapsed = (*s.clock - entry.started).max(0.0);
    if elapsed >= REVEAL_SECS {
        return title.to_owned();
    }
    let progress = 1.0 - (1.0 - elapsed / REVEAL_SECS).powi(3);
    session_view::title::prefix(title, progress)
}

/// Arrival state version narrowed to the tabs present in one strip. Strips with no revealing
/// tab hash to zero, so only the strip owning an active reveal invalidates its memo per frame.
pub(crate) fn strip_version(s: &App, uids: &[String]) -> u64 {
    let TitleArrivals::Revealing(entries) = s.kernel.slots.get(&ARRIVALS) else {
        return 0;
    };
    if *s.appearance_state.reduced_motion {
        return 0;
    }
    use std::hash::{Hash, Hasher};
    let mut h = std::hash::DefaultHasher::new();
    let mut any = false;
    for entry in entries {
        if !uids.iter().any(|uid| uid == entry.uid.as_str()) {
            continue;
        }
        any = true;
        (
            entry.uid.as_str(),
            display_title(s, &entry.uid, &entry.title),
        )
            .hash(&mut h);
    }
    if any { h.finish() } else { 0 }
}

#[cfg(not(target_arch = "wasm32"))]
mod story {
    use rune::Play;

    use crate::stories::{Trigger, replay};
    use crate::{App, Route};

    const FIRST: &str = "New session";
    const RENAMED: &str = "Add dark mode to the settings page";

    const KEYS: &[Trigger] = &[replay(open), Trigger { key: 't', label: "Rename", run: toggle }];

    /// "New session", renamed 0.6 s later, as the server does a few seconds into a turn.
    fn open(s: &mut App, tx: &mut Play<App>) {
        s.finish_stream();
        set(s, FIRST);
        tx.after(0.6, toggle);
    }

    fn toggle(s: &mut App, _: &mut Play<App>) {
        let now = current(s).unwrap_or_default();
        set(s, if now == RENAMED { FIRST } else { RENAMED });
    }

    fn current(s: &App) -> Option<String> {
        let Route::Session { id, .. } = &*s.route else { return None };
        s.sessions.iter().find(|x| &x.id == id).map(|i| i.title.to_string())
    }

    fn set(s: &mut App, to: &str) {
        let Route::Session { id, .. } = (*s.route).clone() else { return };
        if let Some(i) = s.sessions.iter_mut().find(|x| x.id == id) {
            i.title = to.into();
        }
    }

    rune_register::register!(crate::stories::STORY_LIST: crate::stories::Story = [
        crate::stories::Story { path: "Header/Title change", scene: |s| crate::stories::stage(s, crate::stories::header_view), knobs: &[], keys: KEYS, variants: &[] },
    ]);
}

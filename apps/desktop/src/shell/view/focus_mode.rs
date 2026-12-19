//! Temporary desktop reading scale; neither the normal sidebar nor zoom preference is mutated.
use opencode_i18n::t;
use rune::{Align, El, Side, Tx, col, el, row, text};
use std::time::Duration;

use crate::{App, Route, palette::Pal};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Mode {
    #[default]
    Off,
    Reading,
    Adjusting,
}

#[derive(Clone, Copy)]
struct Focus {
    mode: Mode,
    chat: u16,
    panel: u16,
    sidebar: Sidebar,
    motion: Motion,
    show_button: bool,
}

type Scales = [f32; 3];
const NORMAL: Scales = [1.0; 3];
const TRANSITION: f64 = 0.18;

#[derive(Clone, Copy)]
enum Motion {
    Settled(Scales),
    Changing { from: Scales, to: Scales, started: f64, shown: Scales },
}

impl Motion {
    fn shown(self) -> Scales {
        match self {
            Self::Settled(shown) | Self::Changing { shown, .. } => shown,
        }
    }

    fn retarget(&mut self, to: Scales, now: f64, reduced: bool) {
        let from = self.shown();
        *self = if reduced || from == to {
            Self::Settled(to)
        } else {
            Self::Changing { from, to, started: now, shown: from }
        };
    }

    fn tick(&mut self, now: f64, reduced: bool) -> bool {
        let Self::Changing { from, to, started, .. } = *self else { return false };
        let t = ((now - started) / TRANSITION).clamp(0.0, 1.0) as f32;
        if reduced || t >= 1.0 {
            *self = Self::Settled(to);
        } else if let Self::Changing { shown, .. } = self {
            let eased = t * t * (3.0 - 2.0 * t);
            *shown = std::array::from_fn(|i| from[i] + (to[i] - from[i]) * eased);
        }
        true
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Sidebar {
    Collapsed,
    Expanded,
}

enum Event {
    Toggle,
    ToggleScales,
    Zoom { panel: bool, value: u16 },
}

fn update(s: &mut App, event: Event, tx: &mut Tx) {
    let now = *s.clock;
    let reduced = *s.appearance_state.reduced_motion;
    let f = s.kernel.slots.get_or_default(&FOCUS);
    match (f.mode, event) {
        (Mode::Off, Event::Toggle) => f.mode = Mode::Adjusting,
        (_, Event::Toggle) => f.mode = Mode::Off,
        (Mode::Reading, Event::ToggleScales) => { f.mode = Mode::Adjusting; return; }
        (Mode::Adjusting, Event::ToggleScales) => { f.mode = Mode::Reading; return; }
        (Mode::Adjusting, Event::Zoom { panel, value }) => {
            *if panel { &mut f.panel } else { &mut f.chat } = value.clamp(100, 200);
        }
        _ => return,
    }
    f.retarget(now, reduced);
    if reduced { tx.instant(); } else { tx.animated(); }
}

impl Focus {
    fn retarget(&mut self, now: f64, reduced: bool) {
        let to = match self.mode {
            Mode::Off => NORMAL,
            _ => [
                f32::from(self.chat) * 0.01,
                f32::from(self.panel) * 0.01,
                if self.sidebar == Sidebar::Expanded { 1.35 } else { 1.0 },
            ],
        };
        self.motion.retarget(to, now, reduced);
    }
}

pub(crate) fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let active = s.kernel.slots.try_untracked(&FOCUS);
    if active.is_none() && !available(s) { return false; }
    let visible = button_visible();
    let Some(f) = active else {
        s.kernel.slots.get_or_default(&FOCUS).show_button = visible;
        return true;
    };
    if visible == f.show_button && matches!(f.motion, Motion::Settled(_)) { return false; }
    let reduced = *s.appearance_state.reduced_motion;
    let f = s.kernel.slots.get_or_default(&FOCUS);
    f.show_button = visible;
    if !visible && f.mode != Mode::Off {
        f.mode = Mode::Off;
        f.retarget(now, reduced);
    }
    f.motion.tick(now, reduced);
    if matches!(f.motion, Motion::Changing { .. }) {
        tx.wake_after(Duration::from_secs_f64(1.0 / 60.0));
    }
    true
}

impl Default for Focus {
    fn default() -> Self {
        Self { mode: Mode::Off, chat: 115, panel: 115, sidebar: Sidebar::Collapsed, motion: Motion::Settled(NORMAL), show_button: button_visible() }
    }
}

static FOCUS: opencode_kernel::Slot<Focus> = opencode_kernel::Slot::new();
const TOGGLE: &str = "session-focus-toggle";
static FOCUS_ICON: rune::Icon = rune::Icon {
    name: "session-focus",
    view: 24.0,
    body: r#"<path d="M7 3H4a1 1 0 0 0-1 1v3m14-4h3a1 1 0 0 1 1 1v3M3 17v3a1 1 0 0 0 1 1h3m14-4v3a1 1 0 0 1-1 1h-3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/>"#,
};

fn state(s: &App) -> Focus {
    s.kernel.slots.try_get(&FOCUS).copied().unwrap_or_default()
}

fn button_visible() -> bool {
    const PLUGIN: &str = "overtune-sessions-tree";
    const KEY: &str = "showFocusButton";
    thread_local! {
        static VISIBLE: std::cell::Cell<Option<(u64, bool)>> = const { std::cell::Cell::new(None) };
    }
    let stamp = crate::plugin_host::services::store_version(PLUGIN, KEY);
    if let Some((version, visible)) = VISIBLE.get() && version == stamp { return visible; }
    let visible = crate::plugin_host::stores::text(PLUGIN, "plugin.overtune-sessions-tree", KEY)
        .as_deref() != Some("false");
    VISIBLE.set(Some((stamp, visible)));
    visible
}

fn available(s: &App) -> bool {
    !cfg!(target_arch = "wasm32") && !s.narrow() && !s.settings_open() && matches!(*s.route, Route::Session { .. })
}

pub(crate) fn active(s: &App) -> bool {
    available(s) && state(s).mode != Mode::Off
}

pub(crate) fn panel_scale(s: &App) -> f32 {
    scales(s)[1]
}

pub(crate) fn sidebar_expanded(s: &App) -> Option<bool> {
    active(s).then(|| state(s).sidebar == Sidebar::Expanded)
}

pub(crate) fn set_sidebar_expanded(s: &mut App, open: bool) -> bool {
    if !active(s) {
        return false;
    }
    let now = *s.clock;
    let reduced = *s.appearance_state.reduced_motion;
    let f = s.kernel.slots.get_or_default(&FOCUS);
    f.sidebar = if open { Sidebar::Expanded } else { Sidebar::Collapsed };
    f.retarget(now, reduced);
    true
}

fn scales(s: &App) -> Scales {
    if available(s) { state(s).motion.shown() } else { NORMAL }
}

pub(super) fn sidebar_scale(s: &App) -> f32 {
    scales(s)[2]
}

pub(super) fn chat(s: &App, page: El) -> El {
    let scale = scales(s)[0];
    col().key("focus-chat").w_full().grow(1.0).shrink().min_h(0.0).child(
        col().w_frac(scale.recip()).h_frac(scale.recip()).min_h(0.0).origin(0.0, 0.0).scale(scale).child(page),
    )
}

pub(super) fn controls(s: &App, p: &Pal) -> Option<El> {
    if !available(s) { return None; }
    let focus = state(s);
    if !focus.show_button { return None; }
    let mode = focus.mode;
    let on = mode != Mode::Off;
    let button = |key, label: &'static str, selected| {
        el().key(key).role("button").h(28.0).px(7.0).center().radius(5.0).hover(p.hover).press(p.pressed)
            .fill(if selected { p.layer2 } else { rune::Color::TRANSPARENT }).label(label)
    };
    let toggle = button(TOGGLE, if on { t!("rune.focus.exit") } else { t!("rune.focus.enter") }, on)
        .px(0.0).w(28.0).help(t!("rune.focus.title"))
        .child(rune::icon(&FOCUS_ICON, 16.0).key("session-focus-icon").color(if on { p.icon } else { p.icon_muted }))
        .on_press(|s: &mut App, tx: &mut Tx| update(s, Event::Toggle, tx));
    Some(row().gap(2.0).center_y().child(toggle).children(on.then(|| {
        button("session-focus-scale", t!("rune.focus.scales"), mode == Mode::Adjusting)
            .child(text("⌄").font(rune::TextStyle::new(13.0, 530.0)).color(p.text))
            .on_press(|s: &mut App, tx: &mut Tx| update(s, Event::ToggleScales, tx))
    })))
}

pub(super) fn popover(s: &App, p: &Pal) -> Option<El> {
    if !available(s) { return None; }
    let focus = state(s);
    if !focus.show_button || focus.mode != Mode::Adjusting { return None; }
    let slider = |key: &'static str, label: &'static str, value: u16, panel: bool| {
        let value_text = format!("{value}%");
        col().gap(4.0)
            .child(row().justify_between()
                .child(text(label).font(rune::TextStyle::new(12.0, 500.0)).color(p.text))
                .child(text(value_text.clone()).font(rune::TextStyle::new(12.0, 500.0)).color(p.text)))
            .child(rune_kit::Slider::new(key, value.into())
                .range(100.0..=200.0).step(1.0).width(196.0)
                .label(label).hide_label().value_text(value_text)
                .on_change_tx(move |s: &mut App, value, _, tx| update(s, Event::Zoom { panel, value: value as u16 }, tx))
                .build(&opencode_ui::palette::kit(p)))
    };
    Some(col().key("session-focus-popover").w(220.0).padding(12.0).gap(8.0)
        .fill(p.bg_base).radius(9.0).border(1.0, p.border)
        .anchored_fit(TOGGLE, Side::Bottom, Align::End, 6.0).anchored_unscaled()
        .paint_order(4)
        .child(slider("focus-chat-zoom", t!("rune.focus.chat"), focus.chat, false))
        .child(slider("focus-panel-zoom", t!("rune.focus.panel"), focus.panel, true)))
}

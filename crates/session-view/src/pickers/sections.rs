use std::rc::Rc;

use rune::{El, Tx, el, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::{FAVORITES, FREE, Item, PickerHost, PickerItems, Pickers, RECENT, hover};
use crate::palette::Pal;
use crate::popover::{self as pop, LIST};
use crate::style::{UI, UI_MED};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct Subscriptions {
    pub openai: bool,
    pub anthropic: bool,
    pub claude_agent: bool,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Hash)]
pub(super) enum Disclosure {
    Closed,
    #[default]
    Preview,
    Full,
}

#[derive(Clone, Copy)]
enum Action {
    Toggle,
    Resize,
}

impl Disclosure {
    fn step(self, action: Action) -> Self {
        match (self, action) {
            (Self::Closed, _) | (Self::Full, Action::Resize) => Self::Preview,
            (Self::Preview, Action::Resize) => Self::Full,
            (_, Action::Toggle) => Self::Closed,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Group {
    Favorites,
    Recent,
    OpenAI,
    Claude,
    Servers,
    DeepSeek,
    Others,
}

const GROUPS: [Group; 7] = [
    Group::Favorites,
    Group::Recent,
    Group::OpenAI,
    Group::Claude,
    Group::Servers,
    Group::DeepSeek,
    Group::Others,
];

impl Group {
    fn label(self) -> &'static str {
        match self {
            Self::Favorites => opencode_i18n::t!("dialog.model.favorites"),
            Self::Recent => opencode_i18n::t!("dialog.model.recent"),
            Self::OpenAI => "OpenAI",
            Self::Claude => "Claude",
            Self::Servers => opencode_i18n::t!("session.new.location.servers"),
            Self::DeepSeek => "DeepSeek",
            Self::Others => opencode_i18n::t!("settings.providers.title"),
        }
    }

    fn provider(self) -> Option<&'static str> {
        match self {
            Self::OpenAI => Some("openai"),
            Self::Claude => Some("anthropic"),
            _ => None,
        }
    }

    fn limit(self) -> usize {
        match self {
            Self::Favorites | Self::Recent => usize::MAX,
            _ => 2,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Section {
    group: Group,
    state: Disclosure,
    total: usize,
    pub shown: usize,
}

impl Section {
    fn more(self) -> bool {
        self.state != Disclosure::Closed && self.total > self.group.limit()
    }

    fn height(self) -> f32 {
        if self.group.provider().is_some() {
            36.0
        } else {
            pop::HEADER_H
        }
    }

    pub fn extent(self) -> f32 {
        LIST.head
            + self.height()
            + LIST.row_gap
            + (LIST.row_h + LIST.row_gap) * self.shown as f32
            + if self.more() {
                24.0 + LIST.row_gap
            } else {
                0.0
            }
    }

    fn change<S: PickerHost>(self, action: Action, s: &mut S, tx: &mut Tx) {
        let pk = s.pickers_mut();
        let state = &mut pk.sections[self.group as usize];
        *state = state.step(action);
        pk.clear_items_cache();
        pk.active.clear();
        pk.hover = hover::Hover::fresh();
        pk.header_menu.close();
        tx.instant();
    }

    pub fn header<S: PickerHost>(self, s: &S, p: &Pal, list: &mut pop::List) {
        let label = self.group.label();
        let open = self.state != Disclosure::Closed;
        let chevron = if open {
            &ic::CHEVRON_DOWN
        } else {
            &ic::CHEVRON_RIGHT
        };
        let mut head = row()
            .w_full()
            .h_full()
            .ml(-24.0)
            .center_y()
            .gap(7.0)
            .px(6.0)
            .radius(6.0)
            .role("button")
            .expanded(open)
            .label(label.to_owned())
            .on_press(move |s: &mut S, tx: &mut Tx| self.change(Action::Toggle, s, tx))
            .child(icon(chevron, 13.0).color(p.icon_muted));
        if let Some(provider) = self.group.provider() {
            head = head
                .fill(p.hover)
                .hover(p.pressed)
                .children(s.picker_provider_mark(p, provider))
                .child(text(label).font(UI_MED).color(p.text))
                .child(el().grow(1.0))
                .children(s.picker_quota(p, provider));
        } else {
            head = head
                .hover(p.hover)
                .child(text(label).font(UI).color(p.faint));
        }
        list.custom_header(
            p,
            format!("model-section-{}", self.group as usize),
            head,
            self.height(),
        );
    }

    pub fn footer<S: PickerHost>(self, p: &Pal, list: &mut pop::List) {
        if !self.more() {
            return;
        }
        let label = if self.state == Disclosure::Full {
            opencode_i18n::t!("ui.common.showLess").to_owned()
        } else {
            format!(
                "{} · {}",
                opencode_i18n::t!("ui.common.showMore"),
                self.total - self.shown
            )
        };
        list.other(
            row()
                .key(format!("model-more-{}", self.group as usize))
                .h(24.0)
                .w_full()
                .pl(30.0)
                .center_y()
                .radius(6.0)
                .hover(p.hover)
                .role("button")
                .label(label.clone())
                .on_press(move |s: &mut S, tx: &mut Tx| self.change(Action::Resize, s, tx))
                .child(text(label).font(UI).color(p.faint)),
            24.0,
        );
    }
}

pub(super) fn group(pk: &Pickers, subscriptions: Subscriptions, items: Vec<Item>) -> PickerItems {
    let mut groups: [Vec<Item>; GROUPS.len()] = std::array::from_fn(|_| Vec::new());
    let mut tail = Vec::new();
    for mut item in items {
        if matches!(item.group.as_str(), FAVORITES | RECENT) {
            let top = if item.group == RECENT {
                Group::Recent
            } else {
                Group::Favorites
            };
            if pk.sections[top as usize] == Disclosure::Closed
                && let Some(model) = pk.catalog.models.find_key(&item.key)
            {
                groups[top as usize].push(item.clone());
                item.group = model.provider().to_owned();
                item.heading = std::mem::take(&mut item.note);
            }
        }
        if item.workspace.is_some() || item.group == FREE {
            tail.push(item);
            continue;
        }
        let group = match item.group.as_str() {
            FAVORITES => Group::Favorites,
            RECENT => Group::Recent,
            "openai" if subscriptions.openai => Group::OpenAI,
            "anthropic" if subscriptions.anthropic => Group::Claude,
            "claude-agent" if subscriptions.claude_agent => Group::Claude,
            "deepseek" => Group::DeepSeek,
            "ollama" | "lmstudio" | "vllm" => Group::Servers,
            id if id.starts_with("overtune-") => Group::Servers,
            _ => Group::Others,
        };
        if matches!(group, Group::Servers | Group::Others) {
            item.note.clone_from(&item.heading);
        }
        groups[group as usize].push(item);
    }
    let mut visible = Vec::new();
    let mut sections = Vec::new();
    for (group, rows) in GROUPS.into_iter().zip(groups) {
        let total = rows.len();
        if total == 0 {
            continue;
        }
        let state = pk.sections[group as usize];
        let shown = match state {
            Disclosure::Closed => 0,
            Disclosure::Preview => group.limit().min(total),
            Disclosure::Full => total,
        };
        sections.push(Section {
            group,
            state,
            total,
            shown,
        });
        visible.extend(rows.into_iter().take(shown));
    }
    visible.extend(tail);
    let mut items = PickerItems::from_vec(visible);
    items.1 = Some(Rc::from(sections));
    items
}

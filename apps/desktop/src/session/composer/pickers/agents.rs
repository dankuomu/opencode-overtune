use opencode_kit::model::capitalize;

use super::{Item, PickerItems, SharedAgents};
use crate::App;

pub(super) const TEAM: &str = "overtune-mode-teamtune";
const MODES: [(&str, &str, &str, &str); 5] = [
    ("overtune-mode-overtune", "OverTune", "Код и проверка", "Code and verify"),
    (TEAM, "TeamTune", "Подзадачи по согласию в открытом чате", "Opt in to delegation in an open chat"),
    ("overtune-mode-hypertune", "HyperTune", "Задача под ключ", "End-to-end execution"),
    ("overtune-mode-plantune", "PlanTune", "План без правок", "Plan without edits"),
    ("overtune-mode-chattune", "ChatTune", "Чат с браузером", "Chat with browser"),
];

pub(super) fn builtin(agents: &SharedAgents, id: &str) -> bool {
    static HASHES: std::sync::OnceLock<[u64; MODES.len()]> = std::sync::OnceLock::new();
    let Some(index) = MODES.iter().position(|mode| mode.0 == id) else { return false };
    let Some(hash) = agents.system_hash_for(id) else { return id != TEAM && agents.iter().any(|name| name == id) };
    let hashes = HASHES.get_or_init(|| {
        let data: serde_json::Value = serde_json::from_str(include_str!("../../../../assets/overtune-agents.json"))
            .expect("Неверный формат встроенных агентов Overtune");
        MODES.map(|mode| SharedAgents::system_hash(data["agents"][mode.0]["system"].as_str().unwrap()))
    });
    hash == hashes[index]
}

pub(crate) fn label(agents: &SharedAgents, id: &str) -> String {
    if !builtin(agents, id) { return capitalize(id); }
    MODES.iter().find(|mode| mode.0 == id).map_or_else(|| capitalize(id), |mode| mode.1.to_owned())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Source {
    Builtin,
    User,
    Server,
}

impl Source {
    pub(super) fn current(app: &App) -> Self {
        let agents = &app.composer_ext.pickers.catalog.agents;
        if !agents.iter().any(|id| builtin(agents, id)) {
            return Self::Server;
        }
        const PLUGIN: &str = "overtune-sessions-tree";
        const KEY: &str = "agentSource";
        thread_local! {
            static SOURCE: std::cell::Cell<Option<(u64, Source)>> = const { std::cell::Cell::new(None) };
        }
        let stamp = crate::plugin_host::services::store_version(PLUGIN, KEY);
        if let Some((version, source)) = SOURCE.get() && version == stamp {
            return source;
        }
        let saved = crate::plugin_host::stores::text(PLUGIN, "plugin.overtune-sessions-tree", KEY);
        let source = if saved.as_deref() == Some("\"user\"") { Self::User } else { Self::Builtin };
        SOURCE.set(Some((stamp, source)));
        source
    }

    fn visible(self, agents: &SharedAgents) -> impl Iterator<Item = &String> {
        let custom = |id: &str| !builtin(agents, id) && !matches!(id, "build" | "plan");
        let only_custom = self == Self::User && agents.iter().any(|id| custom(id));
        agents.iter().filter(move |id| if only_custom { custom(id) } else { !builtin(agents, id) })
    }

    pub(super) fn draft(self, app: &App, requested: &str) -> String {
        let agents = &app.composer_ext.pickers.catalog.agents;
        match self {
            Self::Server => {
                if agents.is_empty() || agents.iter().any(|id| id == requested) {
                    return requested.to_owned();
                }
                agents[0].clone()
            }
            Self::Builtin => {
                if builtin(agents, requested) {
                    return requested.to_owned();
                }
                MODES.iter().find(|mode| mode.0 != TEAM && builtin(agents, mode.0)).map_or_else(String::new, |mode| mode.0.to_owned())
            }
            Self::User => {
                if self.visible(agents).any(|id| id == requested) {
                    return requested.to_owned();
                }
                self.visible(agents).next().cloned().unwrap_or_default()
            }
        }
    }

    pub(super) fn items(self, app: &App) -> PickerItems {
        let agents = &app.composer_ext.pickers.catalog.agents;
        if self == Self::Builtin {
            let ru = opencode_i18n::locale().id() == "ru";
            return PickerItems::from_vec(MODES.iter()
                .filter(|mode| builtin(agents, mode.0))
                .map(|&(id, name, russian, english)| {
                    let mut item = Item::new(id, name);
                    item.note = if id == TEAM && super::PickerHost::picker_draft(app) {
                        if ru { "Первое сообщение без подзадач" } else { "First message runs without workers" }
                    } else if ru { russian } else { english }.to_owned();
                    item
                }).collect());
        }
        PickerItems::from_vec(self.visible(agents).map(|id| Item::new(id.clone(), capitalize(id))).collect())
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod external_agent;
pub mod composer;
pub mod events;
pub mod inbox;
pub mod menu;
pub mod meta;
pub mod pages;
pub mod timeline;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use external_agent::closing as closing_native;
#[cfg(target_arch = "wasm32")]
pub(crate) fn closing_native(_: &crate::App, _: &str) -> bool { false }

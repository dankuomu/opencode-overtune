use opencode_kit::model::Pending;

use crate::App;

/// Applies one successful `/permission` (`is_form = false`) or `/form` (`is_form = true`) snapshot
/// for `session` at `epoch`: prunes only entries of that kind (and matching `directory` for
/// `session == "global"`) absent from `items` and NOT received over SSE after `epoch` was stamped,
/// then merges `items`.
pub(super) fn apply_pending_kind(s: &mut App, session: &str, directory: Option<&str>, epoch: u64, is_form: bool, items: Vec<Pending>) -> bool {
    let matches_kind = |p: &Pending| matches!(p, Pending::Form { .. }) == is_form;
    let matches_dir = |p: &Pending| {
        session != "global"
            || match (p.directory(), directory.filter(|d| !d.is_empty())) {
                (Some(a), Some(b)) => opencode_kit::path::same(opencode_kit::path::trim(a), opencode_kit::path::trim(b)),
                (None, None) => true,
                _ => false,
            }
    };
    let to_drop: Vec<String> = s.requests.iter().filter(|(sid, id)| {
        sid == session
            && !items.iter().any(|i| i.id() == id)
            && !s.request_reads.arrived_after(id, epoch)
            && match s.pending.iter().find(|p| p.id() == id) {
                Some(p) => matches_kind(p) && matches_dir(p),
                None => session != "global" && (!id.starts_with("per")) == is_form,
            }
    }).map(|(_, id)| id.clone()).collect();
    let mut changed = false;
    let mut dropped: Vec<String> = s.pending.iter().filter(|p| {
        p.session() == session && matches_kind(p) && matches_dir(p)
            && !items.iter().any(|i| i.id() == p.id())
            && !s.request_reads.arrived_after(p.id(), epoch)
    }).map(|p| p.id().to_owned()).collect();
    if !dropped.is_empty() {
        let reads = &s.request_reads;
        s.pending.retain(|p| {
            p.session() != session || !matches_kind(p) || !matches_dir(p)
                || items.iter().any(|i| i.id() == p.id()) || reads.arrived_after(p.id(), epoch)
        });
        changed = true;
    }
    if !to_drop.is_empty() {
        s.requests.retain(|(sid, id)| sid != session || !to_drop.iter().any(|d| d == id));
        for id in to_drop { if !dropped.iter().any(|d| d == &id) { dropped.push(id); } }
        changed = true;
    }
    for id in &dropped {
        s.request_reads.forget_sse(id);
        s.kernel.slots.get_mut(&crate::question::QUESTION).forget(id);
        s.kernel.slots.get_mut(&crate::permission::PERMISSION_SENT).0.remove(id);
        crate::notifications::answered(s, id);
    }
    for p in items { changed |= s.add_pending(p); }
    changed
}

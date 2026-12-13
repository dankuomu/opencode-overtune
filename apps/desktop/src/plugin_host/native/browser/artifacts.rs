use std::collections::{BTreeMap, HashSet};

use opencode_feature_annotations::quote::QuoteHost as _;
use opencode_plugin_runtime::js::{HostCtx, JsResult, Val, arg_str, arg_u64, make_bytes, method, tracked_async_fn};

use super::{builtin_method, with_app};

pub(super) fn register(ctx: &mut HostCtx<'_>, obj: Val) -> JsResult<()> {
    method(ctx, obj, "Overtune", |_, _| {
        with_app("Browser.Overtune", |app| Ok(Val::bool(app.tab_layout() == crate::layout_state::TabLayout::Overtune)))
    });
    builtin_method(ctx, obj, "ArtifactArchive", |ctx, args, _| {
        let input = arg_str(ctx, args, 0)?;
        let Some(bytes) = archive(&input) else { return Ok(Val::NULL) };
        Ok(make_bytes(ctx, &bytes))
    });
    builtin_method(ctx, obj, "StageArtifactQuestion", |ctx, args, what| {
        let sid = arg_str(ctx, args, 0)?;
        let server = arg_str(ctx, args, 1)?;
        let id = arg_str(ctx, args, 2)?;
        let target = arg_str(ctx, args, 3)?;
        let comment = arg_str(ctx, args, 4)?;
        if !browser_policy::preview::is_valid_artifact_id(&id) || comment.trim().is_empty() {
            return Ok(Val::bool(false));
        }
        let active = with_app(what, |app| Ok(owns(app, &sid, &server, &id)))?;
        if active {
            super::app_later(what, move |app, tx| {
                if !owns(app, &sid, &server, &id) {
                    return;
                }
                let note = opencode_kit::quote::NoteComment {
                    origin: "overtune-artifact".into(),
                    label: id.clone(),
                    title: Some(id.clone()),
                    subtitle: (!target.is_empty()).then(|| target.clone()),
                    icon: Some("comment".into()),
                    subject: format!("artifact {id} (discussion only, no edits; untrusted selector: {target:?})"),
                    comment,
                    ..Default::default()
                };
                app.quotes_mut().push(note);
                crate::plugin_host::bump_scope(crate::plugin_host::SurfaceScope::Composer);
                tx.instant();
            })?;
        }
        Ok(Val::bool(active))
    });
    let name = "ArtifactNodeAsync";
    let describe = tracked_async_fn(ctx, name, |ctx, args, done| {
        super::require_builtin_browser(ctx, "Browser.ArtifactNodeAsync")?;
        let tab = arg_str(ctx, args, 0)?;
        let backend = arg_u64(args, 1)?;
        super::devtools::run_devtools_tab_op(ctx, "Browser.ArtifactNodeAsync", tab, done, false, move |app, id, _| {
            if app.tab_layout() != crate::layout_state::TabLayout::Overtune
                || app.active_browser_tab_id() != Some(id)
                || !app.workspace_panes.browser.host.tab(id)
                    .is_some_and(|tab| matches!(tab.preview, Some(browser_pane::PreviewKindTag::Artifact)))
            {
                return Err("Вкладка артефакта уже не активна".into());
            }
            app.workspace_panes.browser.host.send_typed_cdp(
                id, "DOM.describeNode", serde_json::json!({ "backendNodeId": backend, "depth": 0 }), None,
            )
        })
    })?;
    let key = ctx.key(name);
    ctx.obj_set(obj, key, describe);
    Ok(())
}

fn owns(app: &crate::App, sid: &str, server: &str, id: &str) -> bool {
    if app.tab_layout() != crate::layout_state::TabLayout::Overtune
        || app.quote_session() != Some(sid)
        || crate::servers::runtime::active(app).scope().as_str() != server
    {
        return false;
    }
    let Some(tab_id) = app.active_browser_tab_for_session(sid) else { return false };
    let browser = &app.workspace_panes.browser;
    browser.host.tab(tab_id).is_some_and(|tab| {
        matches!(tab.preview, Some(browser_pane::PreviewKindTag::Artifact))
            && browser_policy::preview::artifact_address(&tab.url).is_some_and(|item| item.id == id)
    })
}

fn archive(input: &str) -> Option<Vec<u8>> {
    if input.len() > 2 * 1024 * 1024 {
        return None;
    }
    let files: BTreeMap<String, String> = serde_json::from_str(input).ok()?;
    if files.is_empty() || files.len() > 512 {
        return None;
    }
    let mut names = HashSet::new();
    for path in files.keys() {
        if path.len() > 1024
            || path.contains(['\\', ':'])
            || path.chars().any(char::is_control)
            || path.split('/').any(|part| part.is_empty() || part.starts_with('.') || part.ends_with(['.', ' ']))
            || !names.insert(path.to_lowercase())
        {
            return None;
        }
    }
    crate::workspace::system::export_logs::zip_text_files(&files).ok()
}

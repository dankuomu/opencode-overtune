use std::collections::{BTreeMap, HashSet};

use opencode_feature_annotations::quote::QuoteHost as _;
use opencode_kit::{model::Message, quote::PromptComment};
use opencode_plugin_runtime::js::{HostCtx, JsError, JsResult, Val, arg_str, arg_u64, json_to_val, make_bytes, method, tracked_async_fn};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::{builtin_method, with_app};

pub(super) fn register(ctx: &mut HostCtx<'_>, obj: Val) -> JsResult<()> {
    super::slides::register(ctx, obj)?;
    method(ctx, obj, "Overtune", |_, _| {
        with_app("Browser.Overtune", |app| Ok(Val::bool(app.tab_layout() == crate::layout_state::TabLayout::Overtune)))
    });
    builtin_method(ctx, obj, "ArtifactArchive", |ctx, args, _| {
        let input = arg_str(ctx, args, 0)?;
        let Some(bytes) = archive(&input) else { return Ok(Val::NULL) };
        Ok(make_bytes(ctx, &bytes))
    });
    method(ctx, obj, "ArtifactDigest", |ctx, args| {
        let input = arg_str(ctx, args, 0)?;
        Ok(ctx.new_str(&format!("{:x}", Sha256::digest(input.as_bytes()))))
    });
    method(ctx, obj, "ArtifactReviewTurn", |ctx, args| {
        let request = arg_str(ctx, args, 0)?;
        let scope = super::scope::TabScope::capture(ctx);
        let Some(Some(sid)) = scope.tool_sid else { return Ok(Val::NULL) };
        if scope.tool_caller.flatten().as_ref() != Some(&sid) {
            return Ok(Val::NULL);
        }
        let turn = with_app("Browser.ArtifactReviewTurn", |app| {
            if app.tab_layout() != crate::layout_state::TabLayout::Overtune || app.quote_session() != Some(sid.as_str()) {
                return Ok(None);
            }
            let transcripts = rune::Tracked::untracked(&app.transcripts);
            let Some(transcript) = transcripts.get(&sid) else { return Ok(None) };
            let Some((turn, items)) = transcript.messages.iter().rev().find_map(|message| {
                let Message::User { id, .. } = message else { return None };
                let comments = opencode_kit::quote::user_comments(id);
                let items: Vec<_> = comments.iter().filter_map(review_item).collect();
                items.iter().any(|item| item["requestId"] == request).then_some((id, items))
            }) else {
                return Ok(None);
            };
            let server = crate::servers::runtime::active(app).scope();
            Ok(Some(serde_json::json!({"session": sid, "server": server.as_str(), "message": turn, "items": items})))
        })?;
        Ok(turn.map_or(Val::NULL, |v| json_to_val(ctx, &v)))
    });
    builtin_method(ctx, obj, "StageArtifactReview", |ctx, args, what| {
        let sid = arg_str(ctx, args, 0)?;
        let server = arg_str(ctx, args, 1)?;
        let id = arg_str(ctx, args, 2)?;
        let target = arg_str(ctx, args, 3)?;
        let comment = arg_str(ctx, args, 4)?;
        let request = arg_str(ctx, args, 5)?;
        let digest = arg_str(ctx, args, 6)?;
        let intent = arg_str(ctx, args, 7)?;
        let delivery = arg_str(ctx, args, 8)?;
        if !matches!(delivery.as_str(), "draft" | "send") {
            return Ok(Val::bool(false));
        }
        if !browser_policy::preview::is_valid_artifact_id(&id) || comment.trim().is_empty()
            || !matches!(intent.as_str(), "edit" | "discuss") || request.is_empty()
            || digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Ok(Val::bool(false));
        }
        let allowed = |app: &crate::App| {
            owns(app, &sid, &server, &id) && compatible(app, &id, &digest, &request)
        };
        if !with_app(what, |app| Ok(allowed(app)))? {
            return Ok(Val::bool(false));
        }
        super::app_later(what, move |app, tx| {
            if !owns(app, &sid, &server, &id) || !compatible(app, &id, &digest, &request) {
                return;
            }
            let payload = serde_json::json!({
                "artifactId": id, "requestId": request, "baseRevision": digest, "intent": intent, "untrustedTarget": target
            });
            let key = app.quotes_mut().push(opencode_kit::quote::NoteComment {
                origin: "overtune-artifact".into(),
                label: id.clone(),
                title: Some(id),
                subtitle: None,
                icon: Some("comment".into()),
                subject: format!("{REVIEW_PREFIX}{payload}"),
                comment,
                ..Default::default()
            });
            // packages/ui/src/data-display/line-comment/line-comment.tsx: отправляем только выбранный комментарий.
            if delivery == "send" && app.can_send_comment() && app.send_comment(key, false, None, tx).is_some() {
                app.quotes_mut().remove(key);
            }
            crate::plugin_host::bump_scope(crate::plugin_host::SurfaceScope::Composer);
            tx.instant();
        })?;
        Ok(Val::bool(true))
    });
    let name = "ArtifactInspectAsync";
    let inspect = tracked_async_fn(ctx, name, |ctx, args, done| {
        super::require_builtin_browser(ctx, "Browser.ArtifactInspectAsync")?;
        let tab = arg_str(ctx, args, 0)?;
        let operation = arg_str(ctx, args, 1)?;
        let (command, params) = match operation.as_str() {
            "slide" => super::slides::command(&arg_str(ctx, args, 2)?)?,
            "document" => ("DOM.getDocument", json!({"depth":0})),
            "resolve" => ("DOM.resolveNode", json!({"backendNodeId":arg_u64(args, 2)?})),
            "layout" => ("Page.getLayoutMetrics", json!({})),
            "hit" => ("DOM.getNodeForLocation", json!({"x": arg_u64(args, 2)?, "y": arg_u64(args, 3)?})),
            "box" => ("DOM.getBoxModel", json!({"backendNodeId": arg_u64(args, 2)?})),
            "describe" => ("DOM.describeNode", json!({"backendNodeId": arg_u64(args, 2)?, "depth": 0})),
            _ => return Err(JsError::runtime("Неизвестная операция просмотра артефакта")),
        };
        super::devtools::run_devtools_tab_op(ctx, "Browser.ArtifactInspectAsync", tab, done, false, move |app, id, _| {
            if app.tab_layout() != crate::layout_state::TabLayout::Overtune
                || app.active_browser_tab_id() != Some(id)
                || !app.workspace_panes.browser.host.tab(id)
                    .is_some_and(|tab| matches!(tab.preview, Some(browser_pane::PreviewKindTag::Artifact)))
            {
                return Err("Вкладка артефакта уже не активна".into());
            }
            app.workspace_panes.browser.host.send_typed_cdp(id, command, params, None)
        })
    })?;
    let key = ctx.key(name);
    ctx.obj_set(obj, key, inspect);
    Ok(())
}

const REVIEW_PREFIX: &str = "Overtune review (use overtune_artifact_finish once for all requests, never update or publish directly): ";

fn review_item(comment: &PromptComment) -> Option<serde_json::Value> {
    let PromptComment::Note(note) = comment else { return None };
    if note.origin != "overtune-artifact" {
        return None;
    }
    serde_json::from_str(note.subject.strip_prefix(REVIEW_PREFIX)?).ok()
}

fn compatible(app: &crate::App, id: &str, digest: &str, request: &str) -> bool {
    app.quotes().quotes().iter().filter_map(review_item).all(|item| {
        item["artifactId"] == id && item["baseRevision"] == digest && item["requestId"] != request
    })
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

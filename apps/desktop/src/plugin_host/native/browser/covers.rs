use std::time::Duration;

use browser_pane::PreviewSpec;
use opencode_plugin_runtime::js::{
    Completer, Data, HostCtx, JsResult, Val, arg_opt_bool, arg_str, tracked_async_fn,
};
use rune::time::Instant;
use serde_json::json;

use crate::App;
use crate::surfaces::browser::preview::PreviewTarget;

#[derive(Clone, Copy)]
enum Kind {
    Gallery,
    Slide,
}

enum Phase {
    Loading(Kind),
    Document(u64),
    Resolving(u64),
    Styling(u64),
    Painting(Kind),
    Capturing(u64),
}

pub(crate) struct Cover {
    pub(crate) tab: u64,
    pub(crate) wake: Instant,
    deadline: Instant,
    phase: Phase,
    done: Completer,
}

pub(super) fn register(ctx: &mut HostCtx<'_>, obj: Val) -> JsResult<()> {
    let name = "ArtifactCoverAsync";
    let capture = tracked_async_fn(ctx, name, |ctx, args, done| {
        super::require_builtin_browser(ctx, "Browser.ArtifactCoverAsync")?;
        let server = arg_str(ctx, args, 0)?;
        let sid = arg_str(ctx, args, 1)?;
        let url = arg_str(ctx, args, 2)?;
        let kind = if arg_opt_bool(args, 3)?.unwrap_or(false) {
            Kind::Slide
        } else {
            Kind::Gallery
        };
        super::app_later("Browser.ArtifactCoverAsync", move |app, tx| {
            let empty = || Data::String(String::new());
            if app.workspace_panes.browser.cover.is_some() {
                return done.complete(Data::Nil);
            }
            if app.tab_layout() != crate::layout_state::TabLayout::Overtune
                || app.use_mock_browser()
                || !app.browser_preview_supported()
                || crate::servers::runtime::active(app).scope().as_str() != server
                || !app
                    .preview_server_for(Some(&sid))
                    .is_some_and(|(key, _)| key.scope().as_str() == server)
                || !url.starts_with("artifact://")
            {
                return done.complete(empty());
            }
            let PreviewTarget::Preview {
                display_url,
                spec: spec @ PreviewSpec::Artifact { .. },
            } = app.resolve_preview_target(Some(&sid), &url, false)
            else {
                return done.complete(empty());
            };
            let host = &mut app.workspace_panes.browser.host;
            let tab = host.open_background_preview(&display_url, spec);
            app.bind_preview_tab(tab, Some(&sid));
            let now = Instant::now();
            app.workspace_panes.browser.cover = Some(Box::new(Cover {
                tab,
                wake: now,
                deadline: now + Duration::from_secs(8),
                phase: Phase::Loading(kind),
                done,
            }));
            tx.instant();
        })
    })?;
    let key = ctx.key(name);
    ctx.obj_set(obj, key, capture);
    Ok(())
}

enum Event {
    Loaded,
    DocumentRequested(u64),
    Resolving(u64),
    Styling(u64),
    Styled,
    CaptureStarted(u64),
}

fn step(phase: &mut Phase, event: Event) {
    match (&*phase, event) {
        (Phase::Loading(Kind::Gallery), Event::Loaded) => *phase = Phase::Painting(Kind::Gallery),
        (Phase::Loading(Kind::Slide), Event::DocumentRequested(r)) => *phase = Phase::Document(r),
        (Phase::Document(_), Event::Resolving(r)) => *phase = Phase::Resolving(r),
        (Phase::Resolving(_), Event::Styling(r)) => *phase = Phase::Styling(r),
        (Phase::Styling(_), Event::Styled) => *phase = Phase::Painting(Kind::Slide),
        (Phase::Painting(_), Event::CaptureStarted(request)) => *phase = Phase::Capturing(request),
        _ => {}
    }
}

pub(super) fn poll(app: &mut App, now: Instant) -> bool {
    let browser = rune::Tracked::untracked(&app.workspace_panes.browser);
    let Some(job) = browser.cover.as_ref() else {
        return false;
    };
    if now < job.wake {
        return false;
    }
    let id = job.tab;
    let valid = now < job.deadline
        && browser.host.tab(id).is_some_and(|t| {
            t.load_error.is_none()
                && t.refusal.is_none()
                && matches!(t.preview, Some(browser_pane::PreviewKindTag::Artifact))
        })
        && browser
            .preview_bindings
            .get(&id)
            .is_some_and(|b| b.server_key == *crate::servers::runtime::active(app));
    let browser = &mut *app.workspace_panes.browser;
    let mut job = browser.cover.take().unwrap();
    let mut image = String::new();
    let waiting = valid
        && match job.phase {
            Phase::Loading(kind) => {
                if browser.host.tab(id).is_some_and(|tab| !tab.loading) {
                    match kind {
                        Kind::Gallery => step(&mut job.phase, Event::Loaded),
                        Kind::Slide => {
                            if let Ok(r) = browser.host.send_typed_cdp(
                                id,
                                "DOM.getDocument",
                                json!({"depth":0}),
                                None,
                            ) {
                                step(&mut job.phase, Event::DocumentRequested(r));
                            }
                        }
                    }
                }
                true
            }
            Phase::Document(r) | Phase::Resolving(r) | Phase::Styling(r) => {
                match browser.host.take_cdp_response(r) {
                    None => true,
                    Some(Err(_)) => false,
                    Some(Ok(value)) => {
                        let event = match job.phase {
                        Phase::Document(_) => value["root"]["backendNodeId"].as_u64().and_then(|node| {
                            browser.host.send_typed_cdp(id,"DOM.resolveNode",json!({"backendNodeId":node}),None).ok().map(Event::Resolving)
                        }),
                        Phase::Resolving(_) => value["object"]["objectId"].as_str().and_then(|object| {
                            let params = super::slides::script(object,&json!({"action":"thumbnail"}));
                            browser.host.send_typed_cdp(id,"Runtime.callFunctionOn",params,None).ok().map(Event::Styling)
                        }),
                        Phase::Styling(_) if value["result"]["value"].is_object() => Some(Event::Styled),
                        _ => None,
                    };
                        if let Some(event) = event {
                            step(&mut job.phase, event);
                            true
                        } else {
                            false
                        }
                    }
                }
            }
            Phase::Painting(kind) => {
                let height = match kind {
                    Kind::Gallery => 480,
                    Kind::Slide => 450,
                };
                match browser.host.send_typed_cdp(
                    id,
                    "Page.captureScreenshot",
                    json!({
                        "format": "jpeg", "quality": 65, "captureBeyondViewport": false,
                        "clip": {"x": 0, "y": 0, "width": 800, "height": height, "scale": 0.3}
                    }),
                    None,
                ) {
                    Ok(request) => {
                        step(&mut job.phase, Event::CaptureStarted(request));
                        true
                    }
                    Err(_) => false,
                }
            }
            Phase::Capturing(request) => match browser.host.take_cdp_response(request) {
                None => true,
                Some(Ok(value)) => {
                    if let Some(data) = value["data"].as_str().filter(|s| s.len() <= 120 * 1024) {
                        image.push_str(data);
                    }
                    false
                }
                Some(Err(_)) => false,
            },
        };
    if waiting {
        job.wake = match job.phase {
            Phase::Painting(_) => now + Duration::from_millis(350),
            _ => now + Duration::from_millis(50),
        }
        .min(job.deadline);
        browser.cover = Some(job);
        return false;
    }
    if !valid
        && let (Phase::Capturing(request)
        | Phase::Document(request)
        | Phase::Resolving(request)
        | Phase::Styling(request)) = job.phase
    {
        browser.host.cancel_cdp(request);
    }
    browser.host.set_tab_unthrottled(id, false);
    browser.host.close_tab(id);
    app.revoke_preview_binding(id);
    job.done.complete(Data::String(image));
    true
}

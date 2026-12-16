use std::path::Path;

use browser_pane::PreviewSpec;
use browser_pane::policy::local_file_path;
use browser_pane::policy::preview::relative_to_root;

use super::SessionAttachment;
use crate::App;

pub(super) fn preview_refusal_message(code: &str) -> String {
    match code {
        "browser.address.home" => browser_pane::policy::Refusal::HomeWorkspace.agent_message(false).to_owned(),
        "browser.address.broad_workspace" => browser_pane::policy::Refusal::BroadWorkspace.agent_message(false).to_owned(),
        "browser.address.credentials" => browser_pane::policy::Refusal::Credentials.agent_message(false).to_owned(),
        _ => "The workspace file is outside this session's workspace or cannot be read.".to_owned(),
    }
}

pub(super) fn resolve_workspace_preview(
    att: &SessionAttachment,
    app: &App,
    raw_path: &str,
) -> Result<(String, PreviewSpec), String> {
    if !app.browser_preview_supported() {
        return Err("Previews require an updated browser engine.".into());
    }
    let sid = att.session_id.as_str();
    let rel_in_roots = |p: &str| {
        let roots = app.browser_file_roots(Some(sid));
        roots.iter().find_map(|r| relative_to_root(p, r)).ok_or_else(|| {
            app.broad_workspace_refusal_for_path(Some(sid), p)
                .map_or_else(|| preview_refusal_message("browser.address.workspace"), |r| r.agent_message(false).to_owned())
        })
    };
    let trimmed = raw_path.trim();
    let suffix = trimmed.find(['?', '#']).map(|i| &trimmed[i..]).unwrap_or("");
    let rel = if trimmed.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("file:")) {
        let local = local_file_path(trimmed).ok_or_else(|| "Invalid workspace file URL.".to_owned())?;
        rel_in_roots(&local)?
    } else {
        let clean = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
        if opencode_kit::path::is_absolute(clean) {
            rel_in_roots(&clean.replace('\\', "/"))?
        } else {
            clean.to_owned()
        }
    };
    // Agent previews strictly refuse hidden/dotfile and secret entry documents (`agent = true`).
    match app.resolve_workspace_file_target_with_suffix(sid, &rel, suffix, true) {
        crate::browser::preview::PreviewTarget::Preview { display_url, spec } => {
            if let PreviewSpec::Local { ref root, ref document } = spec
                && !Path::new(root).join(document).is_file()
            {
                return Err("The workspace file no longer exists or cannot be read by this session.".into());
            }
            Ok((display_url, spec))
        }
        crate::browser::preview::PreviewTarget::Refused(code) => Err(preview_refusal_message(code)),
        crate::browser::preview::PreviewTarget::NotPreview => Err(preview_refusal_message("browser.address.workspace")),
    }
}

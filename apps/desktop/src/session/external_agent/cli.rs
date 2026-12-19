use std::{env, path::Path};

// Do not look up the agent relative to a project, even through a PATH symlink.
pub(super) fn discover(project: &Path, name: &str) -> Option<String> {
    let project = project.canonicalize().ok()?;
    let path = env::var_os("PATH").unwrap_or_default();
    let exe = format!("{name}{}", env::consts::EXE_SUFFIX);
    env::home_dir()
        .map(|p| p.join(".local/bin"))
        .into_iter()
        .chain(env::split_paths(&path).filter(|p| p.is_absolute()))
        .filter_map(|dir| dir.join(&exe).canonicalize().ok())
        .find(|bin| bin.is_file() && !bin.starts_with(&project))
        .and_then(|path| path.into_os_string().into_string().ok())
}

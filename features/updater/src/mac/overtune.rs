use std::path::{Path, PathBuf};
use std::process::Command;

use super::{Mac, bundle, check_replaceable, find_app_bundle, read_plist_identity, sweep_old_stages, sweep_swap_leftovers, sync_installed_receipt, target_volume_stage_dir};
use crate::engine::Facts;
use crate::platform::{Report, StagePhase};

pub(crate) fn platform(exe: &Path, facts: Facts) -> Option<Mac> {
    let exe = exe.canonicalize().ok()?;
    let app = bundle::bundle_root_from_exe(&exe)?;
    let bundle = bundle::bundle_info(&app).ok()?;
    if Some(bundle.id.as_str()) != option_env!("OPENCODE_RUNE_BUNDLE_ID")
        || bundle.version != facts.version || check_replaceable(&app).is_err()
    {
        return None;
    }
    let exe_rel = exe.strip_prefix(&app).ok()?.to_path_buf();
    sweep_old_stages(&facts.updates, &facts.updates);
    if let Some(dir) = target_volume_stage_dir(&app) {
        sweep_old_stages(&dir, &facts.updates);
    }
    sweep_swap_leftovers(&app);
    sync_installed_receipt(&facts.updates, &exe, &exe);
    let team = bundle.team.clone();
    let gatekeeper = team.is_some();
    Some(Mac::new(facts, bundle, exe_rel, team, gatekeeper))
}

fn copy_from_image(image: &Path, into: &Path) -> Result<PathBuf, String> {
    let mount = into.with_file_name("volume");
    std::fs::create_dir(&mount).map_err(|e| e.to_string())?;
    let attached = Command::new("/usr/bin/hdiutil")
        .args(["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint"])
        .arg(&mount).arg(image).output().map_err(|e| e.to_string())?;
    if !attached.status.success() {
        return Err(format!("Не удалось открыть DMG: {}", String::from_utf8_lossy(&attached.stderr)));
    }
    let result = find_app_bundle(&mount).and_then(|app| {
        let dest = into.join(app.file_name().ok_or("Нет имени приложения")?);
        let copied = Command::new("/usr/bin/ditto").arg(app).arg(&dest).output().map_err(|e| e.to_string())?;
        if !copied.status.success() {
            return Err(format!("Не удалось скопировать обновление: {}", String::from_utf8_lossy(&copied.stderr)));
        }
        Ok(dest)
    });
    let detached = Command::new("/usr/bin/hdiutil").arg("detach").arg(&mount).output().map_err(|e| e.to_string())?;
    if !detached.status.success() {
        return Err(format!("Не удалось отключить DMG: {}", String::from_utf8_lossy(&detached.stderr)));
    }
    result
}

pub(super) fn code_hash(app: &Path) -> Result<String, String> {
    let output = Command::new("/usr/bin/codesign").args(["-d", "-vvv"]).arg(app).output().map_err(|e| e.to_string())?;
    String::from_utf8_lossy(&output.stderr).lines()
        .find_map(|s| s.strip_prefix("CandidateCDHashFull sha256="))
        .filter(|s| output.status.success() && s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned).ok_or_else(|| "Нет хеша подписи приложения".to_owned())
}

impl Mac {
    pub(super) fn stage_overtune(&self, report: Report<'_>) -> Result<(), String> {
        check_replaceable(&self.bundle.path)?;
        let found = self.engine.found().ok_or("Обновление не найдено")?;
        let staged = self.stage_in_dir(&found.version, &found.target, |dir, unpacked| {
            let image = dir.join("update.dmg");
            self.engine.download_target(&found.target, &image, &|done, total| {
                report(StagePhase::Downloading { delta: false }, done, total);
            })?;
            report(StagePhase::Unpacking, 0, 0);
            let app = copy_from_image(&image, unpacked)?;
            std::fs::remove_file(image).map_err(|e| e.to_string())?;
            report(StagePhase::Verifying, 0, 0);
            if read_plist_identity(&app)? != (self.bundle.id.clone(), found.version.clone()) {
                return Err("Идентификатор или версия приложения не совпадает с обновлением".into());
            }
            bundle::verify_bundle(&app, &self.bundle.id, self.check_team.as_deref(), self.check_gatekeeper)?;
            use std::io::Read;
            let mut header = [0; 8];
            std::fs::File::open(app.join(&self.exe_rel)).and_then(|mut file| file.read_exact(&mut header))
                .map_err(|e| e.to_string())?;
            let cpu = if cfg!(target_arch = "aarch64") { 0x0100000c_u32 } else { 0x01000007_u32 };
            if header[..4] != 0xfeedfacf_u32.to_le_bytes() || header[4..] != cpu.to_le_bytes() {
                return Err("Архитектура обновления не подходит для этого Mac".into());
            }
            Ok(app)
        })?;
        let previous = self.staged.lock().map_err(|e| e.to_string())?.replace(staged);
        if let Some(old) = previous {
            std::fs::remove_dir_all(old.dir).ok();
        }
        Ok(())
    }
}

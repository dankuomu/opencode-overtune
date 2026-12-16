use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::{Platform, Report, Target};
use crate::engine::{Engine, Facts};
use crate::feed;

#[cfg(windows)]
pub(super) mod setup;

/// Установщик проверяется до передачи пользователю. Подпись манифеста не заменяет подпись ОС.
pub(super) struct Overtune {
    pub(super) engine: Engine,
}

impl Overtune {
    pub(super) fn new(exe: &Path, version: &str, channel: &str, updates: PathBuf) -> Option<Self> {
        #[cfg(target_os = "macos")]
        {
            let app = crate::mac::bundle_root_from_exe(&exe.canonicalize().ok()?)?;
            let bundle = crate::mac::bundle_info(&app).ok()?;
            if Some(bundle.id.as_str()) != option_env!("OPENCODE_RUNE_BUNDLE_ID")
                || bundle.version != version
                || crate::mac::updates_disabled_by_policy(&bundle.id)
            {
                return None;
            }
        }
        #[cfg(windows)]
        if crate::windows::updates_disabled_by_policy() || exe.file_name()? != crate::windows::EXE {
            return None;
        }
        Some(Self { engine: Engine::new(Facts {
            version: version.to_owned(),
            channel: channel.to_owned(),
            service: feed::DEFAULT_SERVICE_URL.to_owned(),
            updates: updates.join("overtune").join(channel),
        }) })
    }
}

impl Platform for Overtune {
    fn version(&self) -> &str {
        &self.engine.facts.version
    }

    fn check(&self) -> Result<Option<Target>, String> {
        Ok(self
            .engine
            .check_target(feed::target_name())?
            .map(|found| Target::External {
                version: found.version,
                url: found.target.url,
            }))
    }

    fn external(&self) -> bool {
        true
    }

    fn external_install(&self, url: &str) -> Result<(), String> {
        let found = self
            .engine
            .found()
            .filter(|item| item.target.url == url)
            .ok_or("Сначала проверьте обновления Overtune")?;
        if Engine::preflight_external_url(url)?.is_none() {
            return Ok(());
        }
        let root = &self.engine.facts.updates;
        fs::create_dir_all(root).map_err(|e| e.to_string())?;
        let mut nonce = [0; 8];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut nonce)
            .map_err(|_| "Нет источника случайных чисел")?;
        let dir = root.join(crate::engine::hex(&nonce));
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|e| e.to_string())?;
        }
        #[cfg(windows)]
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        let partial = dir.join("download.part");
        let result = self
            .engine
            .download_target(&found.target, &partial, &|_, _| {})
            .and_then(|()| {
                mark_download(&partial).map_err(|e| e.to_string())?;
                let file = dir.join(if cfg!(windows) {
                    "Overtune-setup.exe"
                } else {
                    "Overtune.dmg"
                });
                fs::rename(&partial, &file).map_err(|e| e.to_string())?;
                reveal(&file).map_err(|e| e.to_string())
            });
        if result.is_err() {
            let _ = fs::remove_file(&partial);
            let _ = fs::remove_dir(&dir);
        }
        result
    }

    fn stage(&self, _: Report<'_>) -> Result<(), String> {
        Err("Для Overtune требуется подтверждение установки".into())
    }

    fn install(&self) -> Result<(), String> {
        Err("Запустите проверенный установщик Overtune".into())
    }
}

#[cfg(target_os = "macos")]
fn mark_download(path: &Path) -> std::io::Result<()> {
    let time = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let status = Command::new("/usr/bin/xattr")
        .args([
            "-w",
            "com.apple.quarantine",
            &format!("0083;{:x};Overtune;", time.as_secs()),
        ])
        .arg(path)
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other("Не удалось пометить загрузку"))
    }
}

#[cfg(windows)]
fn mark_download(path: &Path) -> std::io::Result<()> {
    let mut name = path.as_os_str().to_owned();
    name.push(":Zone.Identifier");
    fs::write(name, "[ZoneTransfer]\r\nZoneId=3\r\n")
}

fn reveal(file: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    let status = Command::new("/usr/bin/open").arg("-R").arg(file).status()?;
    #[cfg(windows)]
    let status = Command::new(crate::windows::system32("rundll32.exe"))
        .arg("url.dll,FileProtocolHandler")
        .arg(
            file.parent()
                .ok_or_else(|| std::io::Error::other("Нет папки загрузки"))?,
        )
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other("Не удалось открыть папку загрузки"))
    }
}

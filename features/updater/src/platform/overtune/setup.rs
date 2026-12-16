use std::fs::{self, File, OpenOptions};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use crate::engine::{self, Engine, Facts};
use crate::feed;
use crate::machine::Target;
use crate::platform::{Platform, Report, StagePhase};

pub(crate) struct Setup {
    engine: Engine,
    root: PathBuf,
    staged: Mutex<Option<Installer>>,
}

struct Installer {
    path: PathBuf,
    sha256: String,
}

impl Drop for Installer {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

impl Installer {
    fn verified(&self) -> Result<File, String> {
        let mut file = OpenOptions::new().read(true).share_mode(1).open(&self.path).map_err(|e| e.to_string())?;
        let hash = win_install::file_sha256(&mut file, &mut [0; 65536]).map_err(|e| e.to_string())?;
        if engine::hex(&hash) != self.sha256 {
            return Err("Контрольная сумма установщика изменилась".into());
        }
        Ok(file)
    }
}

fn owned(root: &Path) -> bool {
    win_install::has_receipt(root) || win_install::installed_by_setup(root)
}

impl Setup {
    pub(crate) fn new(exe: &Path, facts: Facts) -> Option<Self> {
        let root = exe.parent()?;
        if !owned(root) || engine::probe_writable_dir(root.parent()?).is_err() {
            return None;
        }
        Some(Self { engine: Engine::new(facts), root: root.to_owned(), staged: Mutex::new(None) })
    }

    fn hand_off(&self, restart: bool) -> Result<(), String> {
        if !owned(&self.root) {
            return Err("Каталог установки изменился".into());
        }
        let mut slot = self.staged.lock().map_err(|e| e.to_string())?;
        let setup = slot.as_ref().ok_or("Сначала загрузите обновление")?;
        let _pin = match setup.verified() {
            Ok(file) => file,
            Err(error) => {
                slot.take();
                return Err(error);
            }
        };
        let mut command = Command::new(&setup.path);
        command.arg("--updated").arg("--dir").arg(&self.root).current_dir(&self.engine.facts.updates);
        if !restart {
            command.arg("--silent");
        }
        command.spawn().map_err(|e| e.to_string())?;
        slot.take();
        Ok(())
    }
}

impl Platform for Setup {
    fn version(&self) -> &str {
        &self.engine.facts.version
    }

    fn check(&self) -> Result<Option<Target>, String> {
        Ok(self.engine.check_target(feed::target_name())?.map(|found| Target::Download(found.version)))
    }

    fn stage(&self, report: Report<'_>) -> Result<(), String> {
        let found = self.engine.found().ok_or("Обновление не найдено")?;
        let root = &self.engine.facts.updates;
        fs::create_dir_all(root).map_err(|e| e.to_string())?;
        let mut nonce = [0; 16];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut nonce)
            .map_err(|_| "Нет источника случайных чисел")?;
        let setup = Installer {
            path: root.join(format!("Overtune-{}.exe", engine::hex(&nonce))),
            sha256: found.target.sha256.clone(),
        };
        self.engine.download_target(&found.target, &setup.path, &|done, total| {
            report(StagePhase::Downloading { delta: false }, done, total);
        })?;
        report(StagePhase::Verifying, 0, 0);
        let _pin = setup.verified()?;
        report(StagePhase::Unpacking, 0, 0);
        let status = Command::new(&setup.path).arg("--stage").arg("--dir").arg(&self.root)
            .current_dir(root).status().map_err(|e| e.to_string())?;
        if !matches!(status.code(), Some(0 | 2)) {
            return Err(format!("Не удалось подготовить обновление: {status}"));
        }
        *self.staged.lock().map_err(|e| e.to_string())? = Some(setup);
        Ok(())
    }

    fn install(&self) -> Result<(), String> {
        self.hand_off(true)
    }

    fn has_staged(&self) -> bool {
        self.staged.lock().is_ok_and(|slot| slot.is_some())
    }

    fn supports_install_on_quit(&self) -> bool {
        true
    }

    fn installs_on_quit(&self) -> bool {
        crate::install_on_quit_enabled()
    }

    fn install_on_quit(&self) {
        if let Err(err) = self.hand_off(false) {
            eprintln!("Не удалось установить обновление при выходе: {err}");
        }
    }
}

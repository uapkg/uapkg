use super::{executable_name, normalized};
use crate::{
    archive,
    model::read_json,
    setup_path::{self, PathPlan},
    storage::{ContextPaths, atomic_json},
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(super) const RECEIPT: &str = "uapkg-install.json";
const BOOTSTRAP: &str = "uapkg-bootstrap.json";

/// Keep installer details outside the schema-v1 receipt. Releases through 0.3.4
/// reject unknown fields in that receipt, including after an explicit downgrade.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Records {
    launcher: Option<Value>,
    bootstrap: Option<Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Ownership {
    pub schema_version: u32,
    pub directory: PathBuf,
    pub launcher_version: String,
    pub launcher_sha256: String,
    pub path: Option<PathPlan>,
}

pub(super) fn regular(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                meta.file_type().is_file(),
                "Refusing to modify a link or non-file at {}.",
                path.display()
            );
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn record(path: &Path) -> Result<Option<Value>> {
    regular(path)?.then(|| read_json(path)).transpose()
}

pub(super) fn read(directory: &Path) -> Result<Option<Records>> {
    let launcher = record(&directory.join(RECEIPT))?;
    let bootstrap = record(&directory.join(BOOTSTRAP))?;
    Ok(
        (launcher.is_some() || bootstrap.is_some()).then_some(Records {
            launcher,
            bootstrap,
        }),
    )
}

fn parts(records: Option<&Records>) -> [Option<&Value>; 2] {
    [
        records.and_then(|r| r.launcher.as_ref()),
        records.and_then(|r| r.bootstrap.as_ref()),
    ]
}

pub(super) fn write(directory: &Path, records: Option<&Records>) -> Result<()> {
    for (name, next) in [RECEIPT, BOOTSTRAP].into_iter().zip(parts(records)) {
        let path = directory.join(name);
        let current = record(&path)?;
        if current.as_ref() == next {
            continue;
        }
        if let Some(value) = next {
            atomic_json(&path, value)?;
        } else {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

pub(super) fn ownership(records: &Records, directory: &Path) -> Result<Option<Ownership>> {
    let value = records
        .launcher
        .as_ref()
        .context("The installer sidecar has no accompanying launcher ownership receipt.")?;
    ensure!(
        value.get("schemaVersion") == Some(&Value::from(1)),
        "Unknown installation receipt schema. The existing installation was preserved."
    );
    let owner = value["installMethod"]
        .as_str()
        .context("Unknown installation owner.")?;
    crate::updater::ownership_instructions(owner)?;
    ensure!(
        value.get("development").is_none_or(Value::is_null),
        "Refusing a development installation."
    );
    let Some(record) = records.bootstrap.as_ref() else {
        return Ok(None);
    };
    let installation: Ownership = serde_json::from_value(record.clone())?;
    ensure!(
        installation.schema_version == 1 && installation.directory == directory,
        "The installer receipt belongs to a different directory or installer version."
    );
    crate::model::exact_version(&installation.launcher_version)?;
    ensure!(
        installation.launcher_sha256.len() == 64
            && installation
                .launcher_sha256
                .bytes()
                .all(|ch| ch.is_ascii_hexdigit()),
        "Invalid installer executable digest."
    );
    Ok(Some(installation))
}

pub(super) fn with_owner(prior: Option<&Records>, record: &Ownership) -> Result<Records> {
    let launcher = prior
        .and_then(|previous| previous.launcher.clone())
        .unwrap_or_else(|| serde_json::json!({"schemaVersion":1,"installMethod":"standalone"}));
    let mut bootstrap = prior
        .and_then(|previous| previous.bootstrap.as_ref())
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    bootstrap.extend(
        serde_json::to_value(record)?
            .as_object()
            .context("Invalid installer state.")?
            .clone(),
    );
    Ok(Records {
        launcher: Some(launcher),
        bootstrap: Some(Value::Object(bootstrap)),
    })
}

/// Invoked under the existing launcher's update lock, before the update journal is retired.
pub(crate) fn track_update(directory: &Path, old: &str, new: &str, version: &str) -> Result<()> {
    if !directory.join(BOOTSTRAP).try_exists()? {
        return Ok(());
    }
    let Some(value) = read(directory)? else {
        return Ok(());
    };
    let Some(mut owner) = ownership(&value, &normalized(directory)?)? else {
        return Ok(());
    };
    if owner.launcher_sha256 != old && owner.launcher_sha256 != new {
        // A legacy updater may have skipped the sidecar. Its stale digest must
        // not strand the native update journal. The replacement was verified
        // before activation; require that exact new payload to still be live.
        ensure!(
            archive::sha256(&directory.join(executable_name()))? == new,
            "Launcher ownership changed during its update."
        );
    }
    if owner.launcher_sha256 != new {
        owner.launcher_sha256 = new.into();
        owner.launcher_version = version.into();
        write(directory, Some(&with_owner(Some(&value), &owner)?))?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Transaction {
    pub directory: PathBuf,
    pub prior: Option<Records>,
    pub next: Option<Records>,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
    pub backup: Option<String>,
    #[serde(default)]
    pub retain_backup: bool,
    pub path_delta: Option<PathPlan>,
    pub activation: Option<crate::catalog::ActivationChange>,
    pub config: Option<super::config::Change>,
}

fn locations(home: &Path) -> Result<Vec<PathBuf>> {
    let file = home.join("setup/installations.json");
    if regular(&file)? {
        read_json(&file)
    } else {
        Ok(vec![])
    }
}

pub(super) fn previous_directory(home: &Path) -> Result<Option<PathBuf>> {
    // A first, custom install may have been interrupted before its location was
    // recorded. Only rediscover journals whose names match their target path.
    let setup = home.join("setup");
    if setup.is_dir() {
        for entry in fs::read_dir(&setup)? {
            let path = entry?.path();
            let ext = path.extension().and_then(|ext| ext.to_str());
            if !matches!(ext, Some("json" | "committed"))
                || !path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .is_some_and(|stem| {
                        stem.len() == 64 && stem.bytes().all(|b| b.is_ascii_hexdigit())
                    })
                || !regular(&path)?
            {
                continue;
            }
            if let Ok(transaction) = read_json::<Transaction>(&path) {
                let context = ContextPaths {
                    home: home.to_owned(),
                    executable: transaction.directory.join(executable_name()),
                    receipt: None,
                };
                if transaction.directory.is_absolute()
                    && journal(&context).file_stem() == path.file_stem()
                {
                    return Ok(Some(transaction.directory));
                }
            }
        }
    }
    for directory in locations(home)?.into_iter().rev() {
        if !directory.is_absolute() || !directory.is_dir() {
            continue;
        }
        // A stale mapping must never cause a new owner to be modified.
        match read(&directory).and_then(|value| {
            value
                .map(|v| ownership(&v, &directory))
                .transpose()
                .map(Option::flatten)
        }) {
            Ok(Some(_)) => return Ok(Some(directory)),
            Ok(None) => {}
            Err(error) => eprintln!(
                "uapkg: Skipping stale installation location {}: {error}",
                directory.display()
            ),
        }
    }
    Ok(None)
}

impl Transaction {
    fn remember(&self, context: &ContextPaths) -> Result<()> {
        let mut records = locations(&context.home)?;
        records.retain(|path| path != &self.directory);
        if self.next.is_some() {
            records.push(self.directory.clone());
        }
        atomic_json(&context.home.join("setup/installations.json"), &records)
    }
    pub fn backup_path(&self) -> Result<Option<PathBuf>> {
        self.backup
            .as_ref()
            .map(|name| {
                ensure!(
                    name.starts_with(".uapkg-setup-backup-")
                        && crate::model::relative_path(name)?.components().count() == 1,
                    "Invalid setup recovery backup."
                );
                Ok(self.directory.join(name))
            })
            .transpose()
    }
    fn cleanup(&self, journal: &Path) -> Result<()> {
        if !(self.retain_backup && journal.extension().is_some_and(|ext| ext == "committed"))
            && let Some(backup) = self.backup_path()?
            && regular(&backup)?
        {
            ensure!(
                archive::sha256(&backup).ok().as_ref() == self.before_hash.as_ref(),
                "The setup backup changed; it has been preserved."
            );
            fs::remove_file(backup)?;
        }
        fs::remove_file(journal)?;
        Ok(())
    }
    pub fn complete(&self, context: &ContextPaths, journal: &Path) -> Result<()> {
        // Rename first. A crash after the commit must never roll back a successful install.
        let committed = journal.with_extension("committed");
        fs::rename(journal, &committed)?;
        self.remember(context)?;
        self.cleanup(&committed)
    }
    pub fn rollback(&self, context: &ContextPaths, journal: &Path) -> Result<()> {
        let target = self.directory.join(executable_name());
        let actual = regular(&target)?
            .then(|| archive::sha256(&target))
            .transpose()?;
        // Uninstallation is committed when the executable disappears, including Windows self-delete.
        if self.next.is_none() && actual.is_none() && read(&self.directory)?.is_none() {
            if let Some(delta) = &self.path_delta {
                setup_path::remove(delta)?;
            }
            return self.complete(context, journal);
        }
        ensure!(
            actual == self.before_hash || actual == self.after_hash,
            "Setup recovery found an executable changed by another owner. It was preserved at {}.",
            target.display()
        );
        let current = read(&self.directory)?;
        let before = parts(self.prior.as_ref());
        let after = parts(self.next.as_ref());
        ensure!(
            parts(current.as_ref())
                .iter()
                .enumerate()
                .all(|(i, actual)| *actual == before[i] || *actual == after[i]),
            "The installation receipt changed during setup. It was preserved."
        );
        if let Some(config) = &self.config {
            config.undo(context)?;
        }
        if let Some(activation) = &self.activation {
            activation.undo(context)?;
        }
        if let Some(delta) = &self.path_delta {
            if self.next.is_some() {
                setup_path::remove(delta)?;
            } else {
                setup_path::apply(delta)?;
            }
        }
        write(&self.directory, self.prior.as_ref())?;
        if actual != self.before_hash {
            if let Some(previous) = self.backup_path()? {
                ensure!(
                    archive::sha256(&previous).ok().as_ref() == self.before_hash.as_ref(),
                    "Setup backup verification failed."
                );
                super::copy_atomic(
                    &previous,
                    &target,
                    self.before_hash
                        .as_ref()
                        .context("Missing previous launcher digest.")?,
                    actual.is_some(),
                )?;
            } else if self.before_hash.is_none() {
                remove_executable(&target)?;
            } else {
                bail!("The previous launcher needs manual recovery.");
            }
        }
        self.cleanup(journal)
    }
}

pub(super) fn journal(context: &ContextPaths) -> PathBuf {
    use sha2::{Digest, Sha256};
    let id: String = Sha256::digest(context.executable.as_os_str().as_encoded_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    context.home.join("setup").join(format!("{id}.json"))
}

pub(super) fn recover(context: &ContextPaths, directory: &Path, journal: &Path) -> Result<()> {
    let committed = journal.with_extension("committed");
    for (path, is_committed) in [(committed.as_path(), true), (journal, false)] {
        if !regular(path)? {
            continue;
        }
        let transaction: Transaction = read_json(path)?;
        ensure!(
            transaction.directory == directory,
            "Setup recovery record belongs to another installation."
        );
        if is_committed {
            transaction.remember(context)?;
            transaction.cleanup(path)?;
        } else {
            transaction.rollback(context, path)?;
        }
    }
    Ok(())
}

pub(super) fn remove_executable(target: &Path) -> Result<()> {
    if normalized(&std::env::current_exe()?)? == normalized(target)? {
        self_replace::self_delete().context("Could not remove the running launcher.")
    } else {
        fs::remove_file(target)
            .context("Could not remove the launcher. Close other UAPKG processes and retry.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_partial_receipt_write_rolls_back_both_files_without_claiming_the_directory() {
        let temp = tempfile::tempdir().unwrap();
        let directory = normalized(temp.path()).unwrap();
        let target = directory.join(executable_name());
        let context = ContextPaths {
            home: directory.join("profile"),
            executable: target.clone(),
            receipt: None,
        };
        fs::write(&target, b"verified launcher").unwrap();
        fs::write(directory.join("unrelated"), b"keep").unwrap();
        let digest = archive::sha256(&target).unwrap();
        let owned = Ownership {
            schema_version: 1,
            directory: directory.clone(),
            launcher_version: "1.0.0".into(),
            launcher_sha256: digest.clone(),
            path: None,
        };
        let records = with_owner(None, &owned).unwrap();
        let journal = journal(&context);
        let transaction = Transaction {
            directory: directory.clone(),
            prior: None,
            next: Some(records.clone()),
            before_hash: None,
            after_hash: Some(digest),
            backup: None,
            retain_backup: false,
            path_delta: None,
            config: None,
            activation: None,
        };
        atomic_json(&journal, &transaction).unwrap();
        atomic_json(&directory.join(RECEIPT), records.launcher.as_ref().unwrap()).unwrap();
        // The process died before writing the sidecar.
        recover(&context, &directory, &journal).unwrap();
        assert!(
            !target.exists()
                && !directory.join(RECEIPT).exists()
                && !directory.join(BOOTSTRAP).exists()
        );
        assert_eq!(fs::read(directory.join("unrelated")).unwrap(), b"keep");
    }

    #[test]
    fn self_update_only_changes_the_installer_sidecar() {
        let temp = tempfile::tempdir().unwrap();
        let directory = normalized(temp.path()).unwrap();
        let first = "a".repeat(64);
        let next = "b".repeat(64);
        let owner = Ownership {
            schema_version: 1,
            directory: directory.clone(),
            launcher_version: "0.5.0".into(),
            launcher_sha256: first.clone(),
            path: None,
        };
        write(&directory, Some(&with_owner(None, &owner).unwrap())).unwrap();
        let old_bytes = fs::read(directory.join(RECEIPT)).unwrap();
        track_update(&directory, &first, &next, "0.3.4").unwrap();
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct LegacyReceipt {
            schema_version: u32,
            install_method: String,
        }
        let parsed: LegacyReceipt = read_json(&directory.join(RECEIPT)).unwrap();
        assert_eq!(
            (parsed.schema_version, parsed.install_method.as_str()),
            (1, "standalone")
        );
        assert_eq!(fs::read(directory.join(RECEIPT)).unwrap(), old_bytes);
        let recorded: Ownership = read_json(&directory.join(BOOTSTRAP)).unwrap();
        assert_eq!(
            (recorded.launcher_version, recorded.launcher_sha256),
            ("0.3.4".into(), next)
        );
        let executable = directory.join(executable_name());
        fs::write(&executable, b"verified replacement").unwrap();
        let verified = archive::sha256(&executable).unwrap();
        assert!(track_update(&directory, &"c".repeat(64), &"d".repeat(64), "1.1.0").is_err());
        track_update(&directory, &"c".repeat(64), &verified, "1.1.0").unwrap();
        let resumed: Ownership = read_json(&directory.join(BOOTSTRAP)).unwrap();
        assert_eq!(resumed.launcher_sha256, verified);
    }
}

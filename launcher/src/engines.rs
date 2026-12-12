use crate::{
    archive, catalog, diagnostics, github,
    model::{Engine, exact_version, platform, read_json, relative_path},
    notices,
    storage::{ContextPaths, atomic_json},
    transfer::Transfer,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Installation {
    schema_version: u32,
    version: String,
    platform: String,
    #[serde(flatten)]
    extra_fields: crate::storage::ExtraFields,
}

pub struct InstalledEngine {
    pub root: PathBuf,
    pub engine: Engine,
}

fn version_lock(context: &ContextPaths, version: &str, transfer: Transfer) -> Result<fs::File> {
    transfer.lock(
        &context
            .home
            .join("locks")
            .join(format!("cli-{version}.lock")),
    )
}

fn known_policy(context: &ContextPaths, version: &str) -> Result<()> {
    if let Some(index) = catalog::index(context, "cli", true)? {
        index.ensure_runnable(version)?;
    }
    Ok(())
}

fn cleanup_lock(context: &ContextPaths, version: &str) -> Result<Option<fs::File>> {
    let guard = crate::storage::try_lock(
        &context
            .home
            .join("locks")
            .join(format!("cli-{version}.lock")),
    )?;
    if guard.is_none() {
        eprintln!(
            "uapkg: Cleanup of quarantined CLI {version} is deferred while another installation is active."
        );
    }
    Ok(guard)
}

fn managed_directory(context: &ContextPaths, path: &Path) -> Result<()> {
    let home = context.home.canonicalize()?;
    ensure!(
        path.canonicalize()?.starts_with(&home),
        "Refusing cache cleanup outside {}.",
        home.display()
    );
    ensure!(
        !fs::symlink_metadata(path)?.file_type().is_symlink(),
        "Refusing cache cleanup through a symbolic link: {}.",
        path.display()
    );
    Ok(())
}

fn retire_directory(context: &ContextPaths, source: &Path, version: &str) -> Result<()> {
    managed_directory(context, source)?;
    if fs::remove_dir_all(source).is_ok() {
        return Ok(());
    }
    let pending = context.home.join("quarantine-removals");
    if pending.exists() {
        managed_directory(context, &pending)?;
    }
    let retired = pending.join(version);
    fs::create_dir_all(&retired)?;
    managed_directory(context, &pending)?;
    managed_directory(context, &retired)?;
    let temporary = tempfile::Builder::new()
        .prefix("engine-")
        .tempdir_in(&retired)?;
    fs::rename(source, temporary.path().join("engine"))
        .with_context(|| format!("Could not remove quarantined CLI {version} from its managed cache. Close processes using it and retry."))?;
    let path = temporary.keep();
    if fs::remove_dir_all(&path).is_err() {
        eprintln!(
            "uapkg: Removed quarantined CLI {version} from the executable cache; remaining files will be deleted after existing processes exit."
        );
    }
    Ok(())
}

fn purge_staging(context: &ContextPaths, index: &catalog::Index) -> Result<()> {
    let staging = context.home.join("staging");
    if !staging.exists() {
        return Ok(());
    }
    managed_directory(context, &staging)?;
    for entry in fs::read_dir(&staging)? {
        let entry = entry?;
        if !entry.file_name().to_string_lossy().starts_with("engine-")
            || !entry.file_type()?.is_dir()
        {
            continue;
        }
        managed_directory(context, &entry.path())?;
        let version = read_json::<Installation>(&entry.path().join(".release.json"))
            .ok()
            .filter(|record| record.schema_version == 1)
            .map(|record| record.version)
            .or_else(|| {
                let root = entry.path().join("engine");
                root.canonicalize().ok().filter(|path| {
                    path.starts_with(entry.path().canonicalize().unwrap_or_default())
                })?;
                read_json::<Engine>(&root.join("engine.json"))
                    .ok()
                    .map(|engine| engine.version)
            });
        let Some(version) = version else {
            continue;
        };
        if exact_version(&version).is_err()
            || !index
                .release(&version)
                .is_some_and(|release| release.quarantined.is_some())
        {
            continue;
        }
        let Some(_guard) = cleanup_lock(context, &version)? else {
            continue;
        };
        if entry.path().exists() {
            retire_directory(context, &entry.path(), &version)?;
        }
    }
    Ok(())
}

/// Purge every platform, including historical platforms. A Windows executable
/// already in use can be retired from the executable cache and retried later.
pub fn purge_quarantined(context: &ContextPaths, index: &catalog::Index) -> Result<()> {
    let pending = context.home.join("quarantine-removals");
    if pending.exists() {
        managed_directory(context, &pending)?;
        for entry in fs::read_dir(&pending)? {
            let entry = entry?;
            let version = entry.file_name().to_string_lossy().into_owned();
            if exact_version(&version).is_err() {
                continue;
            }
            let Some(_guard) = cleanup_lock(context, &version)? else {
                continue;
            };
            managed_directory(context, &entry.path())?;
            if fs::remove_dir_all(entry.path()).is_err() {
                eprintln!(
                    "uapkg: Quarantined CLI {version} is awaiting cleanup; close any processes using it and run UAPKG again."
                );
            }
        }
    }
    purge_staging(context, index)?;
    let engines = context.home.join("engines");
    if !engines.exists() {
        return Ok(());
    }
    managed_directory(context, &engines)?;
    for release in &index.releases {
        if release.quarantined.is_none() {
            continue;
        }
        exact_version(&release.version)?;
        let Some(_guard) = cleanup_lock(context, &release.version)? else {
            continue;
        };
        let source = engines.join(&release.version);
        let metadata = match fs::symlink_metadata(&source) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if metadata.file_type().is_symlink() {
            fs::remove_file(&source)?;
            continue;
        }
        retire_directory(context, &source, &release.version)?;
    }
    Ok(())
}

fn cached(root: &Path, version: &str, platform: &str) -> Result<InstalledEngine> {
    let receipt: Installation = read_json(&root.join(".installed.json"))?;
    ensure!(
        receipt.schema_version == 1 && receipt.version == version && receipt.platform == platform,
        "CLI cache receipt does not match the selected engine. Remove the damaged directory {} and retry.",
        root.display()
    );
    let engine = Engine::read(root, version, platform)?;
    Ok(InstalledEngine {
        root: root.to_path_buf(),
        engine,
    })
}

pub(crate) fn installed(context: &ContextPaths, version: &str) -> Result<Option<InstalledEngine>> {
    let target = platform()?;
    let root = context.cache_dir(version, target)?;
    if !root.try_exists()? {
        return Ok(None);
    }
    cached(&root, version, target).map(Some)
}

pub fn ensure_installed(
    context: &ContextPaths,
    version: &str,
    offline: bool,
) -> Result<InstalledEngine> {
    install_release(
        context,
        version,
        offline,
        None,
        None,
        false,
        Transfer::explicit(),
    )
}

pub(crate) fn ensure_installed_with_reason(
    context: &ContextPaths,
    version: &str,
    offline: bool,
    reason: &str,
    transfer: Transfer,
) -> Result<InstalledEngine> {
    install_release(
        context,
        version,
        offline,
        Some(reason),
        None,
        false,
        transfer,
    )
}

/// Setup promises that the selected engine can actually run before changing PATH.
pub(crate) fn prepare_for_setup(
    context: &ContextPaths,
    version: &str,
    offline: bool,
) -> Result<InstalledEngine> {
    install_release(
        context,
        version,
        offline,
        None,
        None,
        true,
        Transfer::explicit(),
    )
}

pub(crate) fn install_cli_update(
    context: &ContextPaths,
    version: &str,
    index: &catalog::Index,
    transfer: Transfer,
) -> Result<InstalledEngine> {
    install_release(context, version, false, None, Some(index), false, transfer)
}

fn install_release(
    context: &ContextPaths,
    version: &str,
    offline: bool,
    reason: Option<&str>,
    verified_index: Option<&catalog::Index>,
    repair: bool,
    transfer: Transfer,
) -> Result<InstalledEngine> {
    exact_version(version)?;
    let target = platform()?;
    let published = if verified_index.is_none() {
        let cached = catalog::index(context, "cli", true)?;
        if cached.is_none() && !offline && !context.cache_dir(version, target)?.exists() {
            catalog::index_with_transfer(context, "cli", false, transfer)?
        } else {
            cached
        }
    } else {
        None
    };
    let verified_index = verified_index.or(published.as_ref());
    if let Some(index) = verified_index {
        if let Err(error) = purge_quarantined(context, index) {
            eprintln!("uapkg: Could not finish quarantined CLI cleanup. {error:#}");
        }
        index.ensure_runnable(version)?;
    }
    install_cache(context, version, offline, repair, transfer, |stage| {
        if let Some(index) = verified_index {
            index.supports(version, target)?;
        } else {
            let index = match catalog::index(context, "cli", true)? {
                Some(index) => index,
                None => catalog::index_with_transfer(context, "cli", false, transfer)?
                    .context("No verified CLI index is available.")?,
            };
            index.ensure_runnable(version)?;
            index.supports(version, target)?;
        }
        if transfer.visible()
            && let Some(reason) = reason
        {
            notices::status(format_args!("{reason}"));
        }
        let archive_path = stage.join("engine.tar.gz");
        github::download_artifact(
            &github::client()?,
            "cli",
            version,
            target,
            &archive_path,
            transfer,
        )?;
        let root = stage.join("engine");
        archive::extract(&archive_path, &root)?;
        Ok(root)
    })
}

/// The provider must authenticate its download before returning a staged engine.
/// Cache locking, validation, and activation are shared by all installations;
/// tests substitute only the downloader, never the lock or activation behavior.
#[cfg(test)]
pub(crate) fn install_cached(
    context: &ContextPaths,
    version: &str,
    offline: bool,
    install: impl FnOnce(&Path) -> Result<PathBuf>,
) -> Result<InstalledEngine> {
    install_cache(
        context,
        version,
        offline,
        false,
        Transfer::explicit(),
        install,
    )
}

fn install_cache(
    context: &ContextPaths,
    version: &str,
    offline: bool,
    repair: bool,
    transfer: Transfer,
    install: impl FnOnce(&Path) -> Result<PathBuf>,
) -> Result<InstalledEngine> {
    exact_version(version)?;
    known_policy(context, version)?;
    let target = platform()?;
    let destination = context.cache_dir(version, target)?;
    let _version_lock = version_lock(context, version, transfer)?;
    let previous = destination.with_file_name(format!(".{target}-repair-backup"));
    let journal = destination.with_file_name(format!(".{target}-repair.json"));
    // The old cache was moved only after its replacement had passed the offline probe.
    if journal.try_exists()? {
        let record: Installation = read_json(&journal)?;
        ensure!(
            record.schema_version == 1 && record.version == version && record.platform == target,
            "The CLI repair journal belongs to a different installation."
        );
        if previous.try_exists()? {
            managed_directory(context, &previous)?;
            if destination.try_exists()? {
                cached(&destination, version, target)?;
                fs::remove_dir_all(&previous)?;
            } else {
                fs::rename(&previous, &destination)?;
            }
        }
        fs::remove_file(&journal)?;
    }
    known_policy(context, version)?;
    if destination.try_exists()? {
        let result = cached(&destination, version, target).and_then(|installed| {
            if repair {
                probe_engine(context, &installed)?;
            }
            Ok(installed)
        });
        if result.is_ok() || !repair || offline {
            return result;
        }
        managed_directory(context, &destination)?;
    }
    ensure!(
        !offline,
        "CLI {version} is not cached for {target}. Offline mode prevents downloading it. Disable offline mode and retry to install this version; no other version will be substituted."
    );
    let _lock = transfer.lock(
        &context
            .home
            .join("locks")
            .join(format!("cli-{version}-{target}.lock")),
    )?;
    known_policy(context, version)?;
    let staging_parent = context.home.join("staging");
    fs::create_dir_all(&staging_parent)?;
    let temporary = tempfile::Builder::new()
        .prefix("engine-")
        .tempdir_in(&staging_parent)?;
    atomic_json(
        &temporary.path().join(".release.json"),
        &Installation {
            schema_version: 1,
            version: version.into(),
            platform: target.into(),
            extra_fields: Default::default(),
        },
    )?;
    let root = install(temporary.path())?;
    known_policy(context, version)?;
    ensure!(
        root.canonicalize()?
            .starts_with(temporary.path().canonicalize()?),
        "An engine must be staged inside its installation transaction."
    );
    Engine::read(&root, version, target)?;
    atomic_json(
        &root.join(".installed.json"),
        &Installation {
            schema_version: 1,
            version: version.to_owned(),
            platform: target.to_owned(),
            extra_fields: Default::default(),
        },
    )?;
    fs::create_dir_all(
        destination
            .parent()
            .context("Cache directory has no parent.")?,
    )?;
    if repair {
        probe_engine(context, &cached(&root, version, target)?)?;
    }
    // If the automatic budget elapsed during verification/extraction, leave
    // the active engine intact and let the staging directory clean itself up.
    transfer.check_budget()?;
    let replacing = destination.try_exists()?;
    if replacing {
        ensure!(
            !previous.try_exists()?,
            "An earlier CLI repair backup is still present at {}.",
            previous.display()
        );
        atomic_json(
            &journal,
            &Installation {
                schema_version: 1,
                version: version.into(),
                platform: target.into(),
                extra_fields: Default::default(),
            },
        )?;
        fs::rename(&destination, &previous)?;
    }
    if let Err(error) = fs::rename(&root, &destination) {
        if replacing {
            fs::rename(&previous, &destination)?;
            fs::remove_file(&journal)?;
        }
        return Err(error).context(
            "Could not activate the downloaded CLI. Existing CLI versions were left unchanged.",
        );
    }
    if replacing {
        managed_directory(context, &previous)?;
        fs::remove_dir_all(&previous)?;
        fs::remove_file(journal)?;
    }
    cached(&destination, version, target)
}

pub(crate) fn engine_command(
    context: &ContextPaths,
    installed: &InstalledEngine,
    messages: &[notices::Notice],
) -> Result<Command> {
    let mut command = Command::new(
        installed
            .root
            .join(relative_path(&installed.engine.executable)?),
    );
    for arg in &installed.engine.args {
        command.arg(installed.root.join(relative_path(arg)?));
    }
    command
        .env("UAPKG_LAUNCHER_VERSION", crate::model::VERSION)
        .env("UAPKG_LAUNCHER_EXECUTABLE", &context.executable)
        .env("UAPKG_CLI_VERSION", &installed.engine.version);
    notices::apply(&mut command, messages);
    Ok(command)
}

fn probe_engine(context: &ContextPaths, installed: &InstalledEngine) -> Result<()> {
    let version = crate::updater::probe_version(
        engine_command(context, installed, &[])?
            .arg("--version")
            .env("UAPKG_OFFLINE", "1")
            .current_dir(&context.home),
        "installed default CLI offline",
    )?;
    ensure!(
        version.as_ref() == Some(&installed.engine.version),
        "The installed CLI did not report its expected version {} offline.",
        installed.engine.version
    );
    Ok(())
}

pub fn list(context: &ContextPaths) -> Result<Vec<String>> {
    let mut results = Vec::new();
    let target = platform()?;
    let base = context.home.join("engines");
    if !base.exists() {
        return Ok(results);
    }
    for entry in fs::read_dir(base)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let version = entry.file_name().to_string_lossy().into_owned();
        if exact_version(&version).is_err() {
            continue;
        }
        let root = entry.path().join(target);
        if fs::symlink_metadata(&root).is_ok_and(|metadata| metadata.is_dir())
            && cached(&root, &version, target).is_ok()
        {
            results.push(version);
        }
    }
    results.sort();
    Ok(results)
}

pub fn delegate(
    context: &ContextPaths,
    installed: &InstalledEngine,
    args: &[OsString],
    diagnostic: Option<&diagnostics::LauncherContext>,
    messages: &[notices::Notice],
    invocation: &crate::routing::Invocation,
) -> Result<i32> {
    known_policy(context, &installed.engine.version)?;
    let mut command = engine_command(context, installed, messages)?;
    notices::emit(messages, true);
    command.args(args);
    execute(command, diagnostic, invocation)
}

pub fn execute(
    mut command: Command,
    diagnostic: Option<&diagnostics::LauncherContext>,
    invocation: &crate::routing::Invocation,
) -> Result<i32> {
    diagnostics::apply(&mut command, diagnostic)?;
    if invocation.offline {
        command.env("UAPKG_OFFLINE", "1");
    } else {
        command.env_remove("UAPKG_OFFLINE");
    }
    const RETRY_FLAGS: &str = "UAPKG_INTERNAL_RETRY_FLAGS";
    command.env_remove(RETRY_FLAGS);
    if !invocation.retry_flags.is_empty()
        && matches!(
            invocation.command.as_deref(),
            Some("add" | "install" | "update" | "remove")
        )
    {
        command.env(RETRY_FLAGS, serde_json::to_string(&invocation.retry_flags)?);
    }
    command
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    // Replacing the launcher preserves process identity and all Unix signal and
    // terminal semantics. No pipe/proxy or shell ever sits between user and CLI.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(command.exec()).context("Could not start the selected UAPKG CLI.")
    }
    #[cfg(windows)]
    {
        // Both processes share the console. Let Node handle Ctrl+C; the parent
        // waits so that it returns the child's actual status instead of exiting
        // first and leaving a live CLI behind.
        crate::updater::windows_console_handler()?;
        let status = command
            .status()
            .context("Could not start the selected UAPKG CLI.")?;
        Ok(status.code().unwrap_or(1))
    }
    #[cfg(not(any(unix, windows)))]
    {
        Ok(command.status()?.code().unwrap_or(1))
    }
}

#[cfg(test)]
pub(crate) fn cache_engine_fixture(context: &ContextPaths, version: &str) {
    let target = platform().unwrap();
    let root = context.cache_dir(version, target).unwrap();
    atomic_json(
        &root.join("engine.json"),
        &serde_json::json!({"schemaVersion":1,"version":version,"platform":target,"kind":"sea","executable":"cli"}),
    ).unwrap();
    atomic_json(
        &root.join(".installed.json"),
        &serde_json::json!({"schemaVersion":1,"version":version,"platform":target}),
    )
    .unwrap();
    fs::write(root.join("cli"), b"test executable").unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    };
    use std::time::Duration;

    fn context(directory: &Path) -> ContextPaths {
        ContextPaths {
            home: directory.join("profile"),
            executable: directory.join("launcher"),
            receipt: None,
        }
    }

    #[test]
    fn setup_repairs_a_broken_engine_only_after_its_replacement_runs_offline() {
        let temp = tempfile::tempdir().unwrap();
        let context = context(temp.path());
        let version = "1.2.3";
        let target = platform().unwrap();
        let destination = context.cache_dir(version, target).unwrap();
        fs::create_dir_all(&destination).unwrap();
        fs::write(destination.join("previous"), b"old installation").unwrap();
        assert!(
            install_cache(
                &context,
                version,
                false,
                true,
                Transfer::explicit(),
                |_| anyhow::bail!("interrupted download")
            )
            .is_err()
        );
        assert_eq!(
            fs::read(destination.join("previous")).unwrap(),
            b"old installation"
        );

        let node: PathBuf = std::env::var_os("UAPKG_TEST_NODE")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let output = Command::new("node")
                    .args(["-p", "process.execPath"])
                    .output()
                    .unwrap();
                assert!(output.status.success());
                String::from_utf8(output.stdout).unwrap().trim().into()
            });
        install_cache(&context,version,false,true,Transfer::explicit(),|stage| {
            let root=stage.join("engine");
            fs::create_dir(&root)?;
            let exe=if cfg!(windows) {"node.exe"} else {"node"};
            if fs::hard_link(&node,root.join(exe)).is_err(){fs::copy(&node,root.join(exe))?;}
            fs::write(root.join("cli.cjs"), "if(process.env.UAPKG_OFFLINE!=='1')process.exit(1);console.log(process.env.UAPKG_CLI_VERSION);")?;
            atomic_json(&root.join("engine.json"), &serde_json::json!({"schemaVersion":1,"version":version,"platform":target,"kind":"node","executable":exe,"args":["cli.cjs"]}))?;
            Ok(root)
        }).unwrap();
        assert!(destination.join(".installed.json").is_file());
        assert!(!destination.join("previous").exists());
        assert!(
            !destination
                .with_file_name(format!(".{target}-repair-backup"))
                .exists()
        );
    }

    fn stage_engine(stage: &Path, version: &str) -> Result<PathBuf> {
        let root = stage.join("engine");
        fs::create_dir_all(&root)?;
        let executable = if cfg!(windows) {
            "test-engine.exe"
        } else {
            "test-engine"
        };
        // A real executable lets the failed-download test prove that the
        // previously installed engine still starts, not just that files exist.
        fs::copy(std::env::current_exe()?, root.join(executable))?;
        atomic_json(
            &root.join("engine.json"),
            &Engine {
                schema_version: 1,
                version: version.to_owned(),
                platform: platform()?.to_owned(),
                kind: "sea".to_owned(),
                executable: executable.to_owned(),
                args: Vec::new(),
                extra_fields: Default::default(),
            },
        )?;
        Ok(root)
    }

    #[test]
    fn extended_cache_receipts_and_engine_descriptors_remain_usable_and_unchanged() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        let installed = install_cached(&context, "1.2.3", false, |stage| {
            stage_engine(stage, "1.2.3")
        })
        .unwrap();
        let receipt_path = installed.root.join(".installed.json");
        let descriptor_path = installed.root.join("engine.json");
        let mut receipt: serde_json::Value = read_json(&receipt_path).unwrap();
        receipt["futureInstallation"] = serde_json::json!({"attempt": 2, "flags": [true, null]});
        let mut descriptor: serde_json::Value = read_json(&descriptor_path).unwrap();
        descriptor["futureEngine"] = serde_json::json!({"capabilities": ["new"], "enabled": false});
        atomic_json(&receipt_path, &receipt).unwrap();
        atomic_json(&descriptor_path, &descriptor).unwrap();
        let receipt_bytes = fs::read(&receipt_path).unwrap();
        let descriptor_bytes = fs::read(&descriptor_path).unwrap();

        let parsed: Installation = read_json(&receipt_path).unwrap();
        assert_eq!(
            parsed.extra_fields["futureInstallation"],
            receipt["futureInstallation"]
        );
        assert_eq!(serde_json::to_value(&parsed).unwrap(), receipt);
        let selected = install_cached(&context, "1.2.3", true, |_| {
            panic!("Extended cache metadata must not trigger a replacement download")
        })
        .unwrap();
        assert_eq!(selected.root, installed.root);
        assert_eq!(
            selected.engine.extra_fields["futureEngine"],
            descriptor["futureEngine"]
        );
        assert_eq!(list(&context).unwrap(), ["1.2.3"]);
        assert_eq!(fs::read(&receipt_path).unwrap(), receipt_bytes);
        assert_eq!(fs::read(&descriptor_path).unwrap(), descriptor_bytes);

        receipt["schemaVersion"] = serde_json::json!(2);
        atomic_json(&receipt_path, &receipt).unwrap();
        assert!(cached(&installed.root, "1.2.3", platform().unwrap()).is_err());
        receipt["schemaVersion"] = serde_json::json!(1);
        receipt["version"] = serde_json::json!("9.9.9");
        atomic_json(&receipt_path, &receipt).unwrap();
        assert!(cached(&installed.root, "1.2.3", platform().unwrap()).is_err());
    }

    #[test]
    fn installation_extensions_do_not_relax_required_field_types() {
        let receipt = serde_json::json!({
            "schemaVersion": 1,
            "version": "1.2.3",
            "platform": platform().unwrap(),
            "futureInstallation": {"enabled": true},
        });
        for (key, wrong_type) in [
            ("schemaVersion", serde_json::json!("1")),
            ("version", serde_json::json!(17)),
            ("platform", serde_json::json!(17)),
        ] {
            let mut missing = receipt.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(serde_json::from_value::<Installation>(missing).is_err());
            for invalid in [serde_json::Value::Null, wrong_type] {
                let mut malformed = receipt.clone();
                malformed[key] = invalid;
                assert!(serde_json::from_value::<Installation>(malformed).is_err());
            }
        }
    }

    #[test]
    fn known_signed_policy_blocks_cached_and_missing_marked_engines_before_provider() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        for version in ["1.7.0", "1.7.1", "1.7.2"] {
            install_cached(&context, version, false, |stage| {
                stage_engine(stage, version)
            })
            .unwrap();
        }
        let foreign = context.cache_dir("1.7.2", "win32-arm64").unwrap();
        fs::create_dir_all(&foreign).unwrap();
        fs::write(foreign.join("binary"), b"quarantined bytes").unwrap();
        let index = catalog::cache_moderated_fixture(&context, "cli");
        for (name, version) in [("engine-marked", "1.7.2"), ("engine-yanked", "1.7.1")] {
            let stage = context.home.join("staging").join(name);
            atomic_json(
                &stage.join(".release.json"),
                &Installation {
                    schema_version: 1,
                    version: version.into(),
                    platform: platform().unwrap().into(),
                    extra_fields: Default::default(),
                },
            )
            .unwrap();
            fs::write(stage.join("engine.tar.gz"), b"abandoned archive").unwrap();
        }
        let unknown = context.home.join("staging/engine-unknown");
        fs::create_dir_all(&unknown).unwrap();
        fs::write(unknown.join("engine.tar.gz"), b"unknown archive").unwrap();
        let legacy = context.home.join("staging/engine-legacy");
        stage_engine(&legacy, "1.7.2").unwrap();
        for version in ["1.7.1", "1.7.2"] {
            for offline in [false, true] {
                let error = install_cached(&context, version, offline, |_| {
                    panic!("A marked version must never reach its acquisition provider")
                })
                .err()
                .unwrap();
                assert!(error.to_string().contains("Execution is refused"));
            }
        }
        purge_quarantined(&context, &index).unwrap();
        assert!(!context.home.join("engines/1.7.2").exists());
        assert!(!context.home.join("staging/engine-marked").exists());
        assert!(!legacy.exists());
        assert!(context.home.join("staging/engine-yanked").exists());
        assert!(unknown.exists());
        assert!(
            context
                .cache_dir("1.7.1", platform().unwrap())
                .unwrap()
                .exists()
        );
        assert!(ensure_installed(&context, "1.7.0", true).is_ok());
        assert!(ensure_installed(&context, "1.7.2", false).is_err());
        assert!(!context.home.join("engines/1.7.2").exists());
    }

    #[test]
    fn cleanup_defers_active_installations_without_allowing_the_marked_version() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        let index = catalog::cache_moderated_fixture(&context, "cli");
        let root = context.home.join("engines/1.7.2");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("binary"), b"quarantined").unwrap();
        let guard = version_lock(&context, "1.7.2", Transfer::explicit()).unwrap();
        purge_quarantined(&context, &index).unwrap();
        assert!(root.exists());
        assert!(ensure_installed(&context, "1.7.2", true).is_err());
        drop(guard);
        purge_quarantined(&context, &index).unwrap();
        assert!(!root.exists());
    }

    #[cfg(unix)]
    #[test]
    fn quarantine_cleanup_refuses_an_engines_parent_outside_the_profile() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        fs::create_dir_all(&context.home).unwrap();
        let outside = directory.path().join("outside");
        fs::create_dir_all(outside.join("1.7.2")).unwrap();
        fs::write(outside.join("1.7.2/keep"), b"do not delete").unwrap();
        std::os::unix::fs::symlink(&outside, context.home.join("engines")).unwrap();
        let index = catalog::cache_moderated_fixture(&context, "cli");
        assert!(purge_quarantined(&context, &index).is_err());
        assert!(outside.join("1.7.2/keep").exists());
    }

    #[test]
    fn incompatible_cache_entries_are_not_renamed_or_used_as_platform_fallbacks() {
        let target = platform().unwrap();
        let mut incompatible = vec!["win32-x64", "win32-arm64"];
        if target == "linux-x64-musl" {
            incompatible.push("linux-x64");
        }
        for previous_target in incompatible {
            let directory = tempfile::tempdir().unwrap();
            let context = context(directory.path());
            let staged = stage_engine(directory.path(), "1.2.3").unwrap();
            let mut descriptor: Engine = read_json(&staged.join("engine.json")).unwrap();
            descriptor.platform = previous_target.into();
            atomic_json(&staged.join("engine.json"), &descriptor).unwrap();
            atomic_json(
                &staged.join(".installed.json"),
                &Installation {
                    schema_version: 1,
                    version: "1.2.3".into(),
                    platform: previous_target.into(),
                    extra_fields: Default::default(),
                },
            )
            .unwrap();
            let previous = context.cache_dir("1.2.3", previous_target).unwrap();
            fs::create_dir_all(previous.parent().unwrap()).unwrap();
            fs::rename(staged, &previous).unwrap();
            let original_descriptor = fs::read(previous.join("engine.json")).unwrap();
            let original_receipt = fs::read(previous.join(".installed.json")).unwrap();

            let error = ensure_installed(&context, "1.2.3", true)
                .err()
                .expect("An incompatible cache must not satisfy the selected platform");
            assert!(
                error
                    .to_string()
                    .contains(&format!("not cached for {target}"))
            );
            assert!(!context.cache_dir("1.2.3", target).unwrap().exists());
            assert!(cached(&previous, "1.2.3", target).is_err());
            assert!(Engine::read(&previous, "1.2.3", target).is_err());
            assert_eq!(
                fs::read(previous.join("engine.json")).unwrap(),
                original_descriptor
            );
            assert_eq!(
                fs::read(previous.join(".installed.json")).unwrap(),
                original_receipt
            );
        }
    }

    #[test]
    fn concurrent_installers_share_one_provider_and_activate_only_a_complete_engine() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        let provider_calls = AtomicUsize::new(0);
        let destination = context.cache_dir("1.2.3", platform().unwrap()).unwrap();
        let (staging_ready, ready) = mpsc::channel();
        let (finish_staging, finish) = mpsc::channel();
        let (second_started, started) = mpsc::channel();

        std::thread::scope(|scope| {
            let context_ref = &context;
            let calls = &provider_calls;
            let first = scope.spawn(move || {
                install_cached(context_ref, "1.2.3", false, |stage| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    fs::write(stage.join("download.part"), b"incomplete download")?;
                    staging_ready.send(()).unwrap();
                    finish.recv_timeout(Duration::from_secs(5)).unwrap();
                    stage_engine(stage, "1.2.3")
                })
            });
            ready.recv_timeout(Duration::from_secs(5)).unwrap();
            let second = scope.spawn(move || {
                second_started.send(()).unwrap();
                install_cached(context_ref, "1.2.3", false, |_| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    anyhow::bail!("A concurrent waiter must use the winner's installation.")
                })
            });
            started.recv_timeout(Duration::from_secs(5)).unwrap();
            let lock_path = context
                .home
                .join("locks")
                .join(format!("cli-1.2.3-{}.lock", platform().unwrap()));
            let contender = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(lock_path)
                .unwrap();
            assert!(
                contender.try_lock().is_err(),
                "The installer must hold its real OS lock while staging."
            );
            assert!(
                !destination.exists(),
                "Incomplete staging must never become a selected engine."
            );
            assert!(list(&context).unwrap().is_empty());
            finish_staging.send(()).unwrap();
            let winner = first.join().unwrap().unwrap();
            let waiter = second.join().unwrap().unwrap();
            assert_eq!(winner.root, destination);
            assert_eq!(waiter.root, destination);
            assert_eq!(winner.engine.version, "1.2.3");
            assert_eq!(waiter.engine.version, "1.2.3");
        });
        assert_eq!(provider_calls.load(Ordering::SeqCst), 1);
        assert!(destination.join(".installed.json").is_file());
        assert!(cached(&destination, "1.2.3", platform().unwrap()).is_ok());
        assert_eq!(
            fs::read_dir(context.home.join("staging")).unwrap().count(),
            0
        );
    }

    #[test]
    fn an_interrupted_download_cannot_replace_or_hide_a_working_version() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        let previous = install_cached(&context, "1.2.3", false, |stage| {
            stage_engine(stage, "1.2.3")
        })
        .unwrap();
        fs::write(
            context.home.join("config.json"),
            r#"{"launcher":{"defaultCliVersion":"1.2.3"}}"#,
        )
        .unwrap();
        let executable = previous.root.join(&previous.engine.executable);
        let original_hash = archive::sha256(&executable).unwrap();
        let failed = install_cached(&context, "2.0.0", false, |stage| {
            fs::write(stage.join("download.part"), b"truncated artifact bytes")?;
            Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "Connection closed during artifact download",
            )
            .into())
        });
        assert!(failed.is_err());
        assert!(
            !context
                .cache_dir("2.0.0", platform().unwrap())
                .unwrap()
                .exists()
        );
        assert_eq!(
            fs::read_dir(context.home.join("staging")).unwrap().count(),
            0
        );
        assert_eq!(
            context.settings().unwrap().default_cli_version.as_deref(),
            Some("1.2.3")
        );
        assert_eq!(archive::sha256(&executable).unwrap(), original_hash);
        assert!(
            Command::new(&executable)
                .arg("--list")
                .output()
                .unwrap()
                .status
                .success()
        );
        assert_eq!(list(&context).unwrap().len(), 1);

        // An abruptly terminated process can leave staging files behind. They
        // are never searched as installed versions, even if structurally valid.
        let orphan = context.home.join("staging/engine-interrupted");
        stage_engine(&orphan, "2.0.0").unwrap();
        assert!(
            install_cached(&context, "2.0.0", true, |_| panic!(
                "Offline mode must not call a provider"
            ))
            .is_err()
        );
        assert!(
            install_cached(&context, "1.2.3", true, |_| panic!(
                "Cached execution must not call a provider"
            ))
            .is_ok()
        );
        let retry = install_cached(&context, "2.0.0", false, |stage| {
            stage_engine(stage, "2.0.0")
        })
        .unwrap();
        assert_eq!(retry.engine.version, "2.0.0");
        assert_eq!(archive::sha256(&executable).unwrap(), original_hash);
    }
}

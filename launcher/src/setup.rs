//! First installation and ownership-aware repair of the native launcher.
mod config;
mod input;
mod receipt;

use crate::{
    archive, catalog, engines, github, model, notices, setup_path,
    storage::{self, ContextPaths},
    transfer::Transfer,
};
use anyhow::{Context, Result, ensure};
use input::{Action, Options};
use receipt::{Ownership, RECEIPT, Transaction};
use std::{
    ffi::OsString,
    fs,
    path::{Component, Path, PathBuf},
};

pub(crate) use receipt::track_update;

fn executable_name() -> &'static str {
    if cfg!(windows) { "uapkg.exe" } else { "uapkg" }
}

pub(crate) fn dispatch(args: &[OsString]) -> Option<Result<i32>> {
    // Reuse normal launcher option parsing, including the delimiter and string
    // option boundaries, before deciding whether this is an installer command.
    if args
        .iter()
        .take_while(|arg| *arg != "--")
        .any(|arg| arg == "launcher")
        && let Ok(parsed) = crate::routing::Invocation::parse(args.to_vec())
        && parsed.args.first().is_some_and(|arg| arg == "launcher")
    {
        let action = match parsed.args.get(1).and_then(|arg| arg.to_str()) {
            Some("setup") => Action::Install,
            Some("repair") => Action::Repair,
            Some("uninstall") => Action::Uninstall,
            _ => return None, // Identity probes also work on a downloaded installer.
        };
        let mut options = vec![];
        if parsed.offline {
            options.push("--offline".into());
        }
        if let Some(age) = parsed.minimum_release_age_arg() {
            options.extend(["--min-release-age".into(), age.into()]);
        }
        if let Some(version) = parsed.override_version {
            options.extend(["--cli-version".into(), version.into()]);
        }
        options.extend_from_slice(&parsed.args[2..]);
        return Some(run(action, &options, false));
    }
    if std::env::current_exe().is_ok_and(|path| input::installer_name(&path)) {
        let result = run(Action::Install, args, true);
        #[cfg(windows)]
        {
            use std::io::{IsTerminal, Write};
            if args.is_empty()
                && std::io::stdin().is_terminal()
                && uapkg_windows_environment::has_dedicated_console()
            {
                let code = result.unwrap_or_else(|error| {
                    eprintln!("uapkg: {error:#}");
                    1
                });
                eprint!("Press Enter to close setup. ");
                let _ = std::io::stderr().flush();
                let _ = std::io::stdin().read_line(&mut String::new());
                return Some(Ok(code));
            }
        }
        return Some(result);
    }
    None
}

/// Resolve the existing prefix (including links and junctions) before appending
/// missing directories. This also protects custom install paths through a link.
fn normalized(path: &Path) -> Result<PathBuf> {
    ensure!(
        path.is_absolute() && !path.components().any(|c| matches!(c, Component::ParentDir)),
        "Use an absolute installation path without '..'."
    );
    let mut ancestor = path;
    let mut missing = vec![];
    while !ancestor.try_exists()? {
        ensure!(
            fs::symlink_metadata(ancestor).is_err(),
            "A link points to a missing destination at {}.",
            ancestor.display()
        );
        missing.push(
            ancestor
                .file_name()
                .context("Installation directory does not have an existing root.")?,
        );
        ancestor = ancestor
            .parent()
            .context("Installation directory does not have an existing root.")?;
    }
    let mut resolved = ancestor.canonicalize()?;
    #[cfg(windows)]
    {
        // Keep ordinary drive/UNC spelling in PATH and receipts. Windows canonicalize uses verbatim prefixes.
        use std::path::Prefix;
        if let Some(Component::Prefix(prefix)) = resolved.components().next() {
            let replacement = match prefix.kind() {
                Prefix::VerbatimDisk(letter) => {
                    Some(PathBuf::from(format!("{}:\\", char::from(letter))))
                }
                Prefix::VerbatimUNC(server, share) => {
                    Some(PathBuf::from(r"\\").join(server).join(share))
                }
                _ => None,
            };
            if let Some(mut clean) = replacement {
                for component in resolved.components().skip(1) {
                    if let Component::Normal(value) = component {
                        clean.push(value);
                    }
                }
                resolved = clean;
            }
        }
    }
    resolved.extend(missing.into_iter().rev());
    Ok(resolved)
}

fn protected(path: &Path, development: &Path) -> bool {
    #[cfg(windows)]
    {
        Path::new(&path.to_string_lossy().to_lowercase())
            .starts_with(development.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        path.starts_with(development)
    }
}

fn copy_atomic(source: &Path, target: &Path, expected_hash: &str, replace: bool) -> Result<()> {
    if target.is_file() && normalized(target)? == normalized(&std::env::current_exe()?)? {
        ensure!(
            archive::sha256(source)? == expected_hash,
            "Launcher payload changed during setup."
        );
        return self_replace::self_replace(source)
            .context("Could not restore the running launcher.");
    }
    let staging = tempfile::NamedTempFile::new_in(
        target.parent().context("Missing destination directory.")?,
    )?;
    fs::copy(source, staging.path())?;
    staging.as_file().sync_all()?;
    ensure!(
        archive::sha256(staging.path())? == expected_hash,
        "Launcher copy failed verification."
    );
    if replace {
        staging.persist(target)
    } else {
        staging.persist_noclobber(target)
    }
    .map_err(|error| error.error)?;
    Ok(())
}

/// A normal invocation can be the first process after a crash. Recover before
/// allowing it to update the executable or activate a new CLI selector.
pub(crate) fn recover_before_use(context: &ContextPaths) -> Result<bool> {
    if context.ownership() != "standalone"
        || !context.home.join("setup").is_dir()
        || context
            .executable
            .file_name()
            .is_none_or(|name| name != executable_name())
    {
        return Ok(false);
    }
    let executable = normalized(&context.executable)?;
    let recovery = ContextPaths {
        executable,
        home: context.home.clone(),
        receipt: None,
    };
    let journal = receipt::journal(&recovery);
    if !journal.try_exists()? && !journal.with_extension("committed").try_exists()? {
        return Ok(false);
    }
    let directory = recovery
        .executable
        .parent()
        .context("Missing installation directory.")?;
    let _install = storage::lock(&recovery.home.join("locks/setup.lock"))?;
    let _update = storage::lock(&directory.join("uapkg-update.lock"))?;
    let before = archive::sha256(&recovery.executable)?;
    receipt::recover(&recovery, directory, &journal)?;
    ensure!(
        recovery.executable.is_file() && archive::sha256(&recovery.executable)? == before,
        "Recovered the earlier installation. Run the installer or launcher again."
    );
    Ok(true)
}

fn run(action: Action, args: &[OsString], from_browser: bool) -> Result<i32> {
    let args = if let Some(end) = args.iter().position(|arg| arg == "--") {
        ensure!(
            end + 1 == args.len(),
            "Installer commands take no positional arguments after --."
        );
        &args[..end]
    } else {
        args
    };
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        input::help(action);
        return Ok(0);
    }
    ensure!(
        !cfg!(feature = "development"),
        "Use a production launcher for setup. Development installations are managed by build:link and build:unlink."
    );
    let source = normalized(&std::env::current_exe()?)?;
    let user = PathBuf::from(
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .context("Could not determine the user home directory.")?,
    );
    let home = normalized(&user.join(".uapkg"))?;
    let development = normalized(&user.join(".uapkg-development"))?;
    ensure!(
        !protected(&home, &development),
        "The production profile resolves to the development profile."
    );
    let source_dir = source.parent().context("Launcher has no directory.")?;
    ensure!(
        !protected(&source, &development),
        "The development installation is protected."
    );
    let installed_source = source
        .file_name()
        .is_some_and(|name| name == executable_name())
        && source_dir.join(RECEIPT).try_exists()?;
    if installed_source {
        let source_context = ContextPaths::for_executable(source.clone())?;
        crate::updater::ownership_instructions(source_context.ownership())?;
    }
    let default_directory = if !from_browser && (action != Action::Install || installed_source) {
        source_dir.to_path_buf()
    } else if args.iter().any(|arg| {
        arg == "--install-dir"
            || arg
                .to_str()
                .is_some_and(|text| text.starts_with("--install-dir="))
    }) {
        home.join("bin")
    } else {
        receipt::previous_directory(&home)?.unwrap_or_else(|| home.join("bin"))
    };
    let mut options = input::parse(action, default_directory, args)?;
    if !options.yes
        && !options.skip_path
        && let Ok(directory) = normalized(&options.directory)
        && let Ok(Some(value)) = receipt::read(&directory)
        && let Ok(Some(existing)) = receipt::ownership(&value, &directory)
    {
        options.skip_path = existing.path.is_none();
    }
    let mut context = ContextPaths {
        home,
        executable: source.clone(),
        receipt: None,
    };
    let (default, config_file) = if action == Action::Uninstall {
        (String::new(), None)
    } else {
        let settings = context.settings()?;
        (
            settings
                .global_cli_version
                .context("No global CLI default is configured.")?,
            settings.config_file,
        )
    };
    if !input::confirm(&mut options, &default, config_file.as_deref(), &context)? {
        println!("Cancelled.");
        return Ok(0);
    }
    let directory = normalized(&options.directory)?;
    ensure!(
        !protected(&directory, &development),
        "The development installation is protected."
    );
    context.executable = directory.join(executable_name());
    if action != Action::Install {
        ensure!(
            directory.is_dir(),
            "There is no managed installation in {}.",
            directory.display()
        );
    }
    let journal = receipt::journal(&context);
    if !journal.try_exists()? && !journal.with_extension("committed").try_exists()? {
        // Detect another installation before creating even a lock in its directory.
        let prior = receipt::read(&directory)?;
        let owner = prior
            .as_ref()
            .map(|v| receipt::ownership(v, &directory))
            .transpose()?
            .flatten();
        let exists = receipt::regular(&context.executable)?;
        if action != Action::Install {
            ensure!(
                owner.is_some(),
                "No installer ownership record exists in {}.",
                directory.display()
            );
        } else if owner.is_none() && (prior.is_some() || exists) {
            ensure!(
                exists,
                "An unowned installation receipt exists in {}.",
                directory.display()
            );
            if !input::confirm_adoption(&mut options, &context.executable)? {
                if options.yes {
                    anyhow::bail!(
                        "A manual or unowned launcher exists at {}. Use --adopt to adopt a matching official launcher.",
                        context.executable.display()
                    );
                }
                println!("Cancelled.");
                return Ok(0);
            }
        }
    }
    let _install_lock = storage::lock(&context.home.join("locks/setup.lock"))?;
    fs::create_dir_all(&directory)?;
    // Serialize with automatic and manual launcher replacement. A pending updater
    // has its own recovery protocol and must be completed before setup takes ownership.
    if directory.join("uapkg-update.json").try_exists()? {
        let existing = ContextPaths::for_executable(context.executable.clone())?;
        crate::updater::recover_installation(&existing)?;
    }
    let _update_lock = storage::lock(&directory.join("uapkg-update.lock"))?;
    ensure!(
        !directory.join("uapkg-update.json").try_exists()?,
        "An interrupted launcher update needs recovery. Retry setup."
    );
    receipt::recover(&context, &directory, &journal)?;
    let prior = receipt::read(&directory)?;
    let owner = prior
        .as_ref()
        .map(|value| receipt::ownership(value, &directory))
        .transpose()?
        .flatten();
    if action != Action::Install {
        ensure!(
            owner.is_some(),
            "No installer ownership record exists in {}.",
            directory.display()
        );
    }
    if action == Action::Uninstall {
        uninstall(
            &context,
            prior.context("Missing installation receipt.")?,
            &owner.context("Missing installer ownership.")?,
            &journal,
        )?;
        println!(
            "Removed the UAPKG launcher. Configuration, cached CLI versions and credentials were retained."
        );
        return Ok(0);
    }
    // Recovery or another installer may have changed the settings since the preview.
    let settings = context.settings()?;
    install(
        &context, &source, &options, &settings, prior, owner, &journal,
    )?;
    Ok(0)
}

fn staged_official(context: &ContextPaths, version: &str, stage: &Path) -> Result<PathBuf> {
    let target = model::platform()?;
    let index = catalog::index_with_transfer(context, "launcher", false, Transfer::explicit())?
        .context("No signed launcher release index is available.")?;
    index.ensure_runnable(version)?;
    index.supports(version, target)?;
    fs::create_dir_all(stage)?;
    let archive = stage.join("launcher.tar.gz");
    github::download_artifact(
        &github::client()?,
        "launcher",
        version,
        target,
        &archive,
        Transfer::explicit(),
    )?;
    let extracted = stage.join("launcher");
    archive::extract(&archive, &extracted)?;
    let executable = extracted.join(executable_name());
    ensure!(
        receipt::regular(&executable)?,
        "The signed archive has no launcher for this platform."
    );
    Ok(executable)
}

/// Older launchers do not know about the installer sidecar. An old launcher
/// can legitimately self-update without recording its successor's digest here.
/// Treat version tracking as a hint; only the signed release bytes prove identity.
fn repair_payload(
    context: &ContextPaths,
    owner: &Ownership,
    hash: Option<&String>,
    source: &Path,
    options: &Options,
    stage: &Path,
) -> Result<(PathBuf, String, bool)> {
    ensure!(
        !options.offline,
        "Launcher repair requires a signed release archive. Retry online."
    );
    if hash.is_none() {
        return Ok((
            staged_official(context, &owner.launcher_version, stage)?,
            owner.launcher_version.clone(),
            false,
        ));
    }
    let hint = if hash == Some(&archive::sha256(source)?) {
        Some(model::VERSION.into())
    } else {
        model::read_json::<catalog::Tracking>(&context.home.join("catalog/launcher/tracking.json"))
            .ok()
            .map(|tracking| tracking.version)
            .filter(|v| model::exact_version(v).is_ok())
    };
    let version = hint.as_deref().unwrap_or(&owner.launcher_version);
    let verified = staged_official(context, version, &stage.join("identity"))?;
    if hash == Some(&archive::sha256(&verified)?) {
        return Ok((context.executable.clone(), version.into(), false));
    }
    ensure!(
        options.action == Action::Repair,
        "The launcher was replaced or damaged. Its bytes were preserved. To restore the signed launcher while keeping a copy of these bytes, run the installer with 'launcher repair --install-dir \"{}\"'.",
        owner.directory.display()
    );
    let replacement = if version == owner.launcher_version {
        verified
    } else {
        staged_official(context, &owner.launcher_version, &stage.join("repair"))?
    };
    Ok((replacement, owner.launcher_version.clone(), true))
}

fn select_cli(
    context: &ContextPaths,
    options: &Options,
    settings: &model::Settings,
) -> Result<catalog::Resolution> {
    let selector = options
        .version
        .as_deref()
        .or(settings.global_cli_version.as_deref())
        .context("No global CLI default is configured.")?;
    let transfer = Transfer::explicit();
    catalog::index_with_transfer(context, "cli", options.offline, transfer)?;
    catalog::resolve_cli(
        context,
        selector,
        options.offline,
        true,
        options
            .minimum_release_age
            .unwrap_or(settings.minimum_release_age),
        transfer,
    )
}

fn install(
    context: &ContextPaths,
    source: &Path,
    options: &Options,
    settings: &model::Settings,
    prior: Option<receipt::Records>,
    owner: Option<Ownership>,
    journal: &Path,
) -> Result<()> {
    let target = &context.executable;
    let directory = target.parent().context("Missing launcher directory.")?;
    let exists = receipt::regular(target)?;
    let before_hash = exists.then(|| archive::sha256(target)).transpose()?;
    if owner.is_none() && (prior.is_some() || exists) {
        ensure!(
            options.adopt && exists,
            "A manual or unowned installation exists at {}. Use --adopt to adopt a matching official launcher.",
            target.display()
        );
    }
    let temp = tempfile::Builder::new()
        .prefix(".uapkg-setup-")
        .tempdir_in(directory)?;
    let policy =
        catalog::index_with_transfer(context, "launcher", options.offline, Transfer::explicit())?;
    let (payload, version, retain_backup) = match (&owner, &before_hash) {
        (Some(owned), Some(hash)) if &owned.launcher_sha256 == hash => {
            (target.clone(), owned.launcher_version.clone(), false)
        }
        (Some(owned), hash) => {
            repair_payload(context, owned, hash.as_ref(), source, options, temp.path())?
        }
        (None, Some(hash)) => {
            ensure!(
                !options.offline,
                "Adoption requires the signed launcher archive. Retry online."
            );
            let old_version = options.adopt_version.as_deref().unwrap_or(model::VERSION);
            let official = staged_official(context, old_version, temp.path())?;
            ensure!(
                &archive::sha256(&official)? == hash,
                "The existing launcher differs from the official {old_version} release. It was preserved. To authenticate an older manual launcher use --adopt --adopt-version <exact-launcher-version>."
            );
            (source.to_owned(), model::VERSION.into(), false)
        }
        (None, None) => (source.to_owned(), model::VERSION.into(), false),
    };
    if let Some(policy) = policy {
        policy.ensure_runnable(&version)?;
    }
    crate::updater::health(&payload, &version)?;
    let after_hash = archive::sha256(&payload)?;
    let mut resolution = select_cli(context, options, settings)?;
    notices::emit_selection(&mut resolution.messages, !options.offline);
    notices::emit(&resolution.messages, false);
    let engine = engines::prepare_for_setup(context, &resolution.version, options.offline)?;
    let path = match owner.as_ref().and_then(|o| o.path.clone()) {
        Some(plan) => Some(plan),
        None if !options.skip_path && (owner.is_none() || options.enable_path) => {
            Some(setup_path::plan(directory)?)
        }
        _ => None,
    };
    let next = receipt::with_owner(
        prior.as_ref(),
        &Ownership {
            schema_version: 1,
            directory: directory.to_owned(),
            launcher_version: version,
            launcher_sha256: after_hash.clone(),
            path: path.clone(),
        },
    )?;
    let delta = if options.skip_path {
        None
    } else {
        path.as_ref().map(setup_path::pending).transpose()?
    };
    let backup = if before_hash.is_some() && before_hash.as_ref() != Some(&after_hash) {
        let mut backup = tempfile::Builder::new()
            .prefix(".uapkg-setup-backup-")
            .tempfile_in(directory)?;
        std::io::copy(&mut fs::File::open(target)?, backup.as_file_mut())?;
        backup.as_file().sync_all()?;
        fs::set_permissions(backup.path(), fs::metadata(target)?.permissions())?;
        Some(backup)
    } else {
        None
    };
    let transaction = Transaction {
        directory: directory.to_owned(),
        prior,
        next: Some(next.clone()),
        before_hash,
        after_hash: Some(after_hash.clone()),
        backup: backup
            .as_ref()
            .and_then(|b| b.path().file_name()?.to_str().map(str::to_owned)),
        path_delta: delta,
        retain_backup,
        activation: catalog::ActivationChange::capture(context, &resolution)?,
        config: options
            .version
            .as_deref()
            .filter(|selector| Some(*selector) != settings.global_cli_version.as_deref())
            .map(|selector| config::Change::stage(context, &engine, selector))
            .transpose()?,
    };
    let live_hash = receipt::regular(target)?
        .then(|| archive::sha256(target))
        .transpose()?;
    ensure!(
        live_hash == transaction.before_hash && receipt::read(directory)? == transaction.prior,
        "The installation changed during preparation. Retry setup."
    );
    storage::atomic_json(journal, &transaction)?;
    if let Some(file) = backup {
        file.keep()?;
    }
    let result = (|| -> Result<()> {
        if transaction.after_hash != transaction.before_hash {
            copy_atomic(
                &payload,
                target,
                &after_hash,
                transaction.before_hash.is_some(),
            )?;
        }
        receipt::write(directory, Some(&next))?;
        if let Some(delta) = &transaction.path_delta {
            setup_path::apply(delta)?;
        }
        catalog::activate(context, "cli", &resolution)?;
        if let Some(change) = &transaction.config {
            change.apply(context)?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        transaction.rollback(context, journal)?;
        return Err(error);
    }
    transaction.complete(context, journal)?;
    if retain_backup && let Some(backup) = transaction.backup_path()? {
        eprintln!(
            "uapkg: Retained the replaced executable at {}.",
            backup.display()
        );
    }
    println!(
        "Installed {}.\nGlobal CLI selector: {}\nSelected CLI version: {}",
        target.display(),
        resolution.requested,
        resolution.version
    );
    if let Some(plan) = path
        && !options.skip_path
    {
        println!("{}", plan.activation());
    } else {
        println!(
            "Run {} directly or add {} to PATH.",
            target.display(),
            directory.display()
        );
    }
    setup_path::warn_if_shadowed(target);
    Ok(())
}

fn uninstall(
    context: &ContextPaths,
    prior: receipt::Records,
    owner: &Ownership,
    journal: &Path,
) -> Result<()> {
    let target = &context.executable;
    let exists = receipt::regular(target)?;
    if exists {
        ensure!(
            archive::sha256(target)? == owner.launcher_sha256,
            "The executable at {} has changed. Its receipt and PATH changes have been preserved.",
            target.display()
        );
    }
    let transaction = Transaction {
        directory: owner.directory.clone(),
        prior: Some(prior),
        next: None,
        before_hash: exists.then(|| owner.launcher_sha256.clone()),
        after_hash: None,
        backup: None,
        retain_backup: false,
        path_delta: owner.path.as_ref().map(setup_path::installed).transpose()?,
        activation: None,
        config: None,
    };
    storage::atomic_json(journal, &transaction)?;
    let result = (|| -> Result<()> {
        if let Some(delta) = &transaction.path_delta {
            setup_path::remove(delta)?;
        }
        receipt::write(&owner.directory, None)?;
        if exists {
            receipt::remove_executable(target)?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        transaction.rollback(context, journal)?;
        return Err(error);
    }
    transaction.complete(context, journal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_reevaluates_latest_with_the_global_release_age() {
        let temp = tempfile::tempdir().unwrap();
        let context = ContextPaths {
            home: temp.path().to_owned(),
            executable: temp.path().join(executable_name()),
            receipt: None,
        };
        catalog::cache_moderated_fixture(&context, "cli");
        storage::atomic_json(
            &context.home.join("catalog/cli/resolutions.json"),
            &serde_json::json!({"active": {"latest": "1.6.9"}}),
        )
        .unwrap();
        let mut options =
            input::parse(Action::Install, "bin".into(), &["--offline".into()]).unwrap();
        let mut settings = context.settings().unwrap();
        settings.auto_cli_update = false;
        settings.minimum_release_age = crate::release_age::MinimumReleaseAge::parse("0");
        let selected = select_cli(&context, &options, &settings).unwrap();
        assert_eq!(selected.requested, "latest");
        assert_eq!(selected.version, "1.7.0");
        assert_eq!(
            catalog::active_version(&context, "cli", "latest")
                .unwrap()
                .as_deref(),
            Some("1.6.9")
        );

        settings.minimum_release_age = crate::release_age::MinimumReleaseAge::BeyondTimestampRange;
        assert!(select_cli(&context, &options, &settings).is_err());
        let override_options = input::parse(
            Action::Install,
            "bin".into(),
            &["--min-release-age=0".into(), "--offline".into()],
        )
        .unwrap();
        let selected = select_cli(&context, &override_options, &settings).unwrap();
        assert_eq!(selected.requested, "latest");
        assert_eq!(selected.version, "1.7.0");
        options.version = Some("latest".into());
        assert!(select_cli(&context, &options, &settings).is_err());
        options.version = Some("1.7.0".into());
        assert_eq!(
            select_cli(&context, &options, &settings).unwrap().version,
            "1.7.0"
        );
    }
}

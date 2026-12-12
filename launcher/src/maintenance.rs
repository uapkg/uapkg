use crate::{
    catalog::{self, Index, Resolution},
    engines::{self, InstalledEngine},
    model::{exact_version, platform, read_json},
    notices::{self, Notice},
    release_age::{self, MinimumReleaseAge, automatic_candidate},
    storage::{ContextPaths, ExtraFields, atomic_json, lock, preserve_json_fields, try_lock},
    transfer::{self, Transfer},
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const DAY: u64 = 24 * 60 * 60;

#[derive(Default)]
pub(crate) struct PolicyRefresh {
    pub cli: RefreshState,
    pub launcher: RefreshState,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum RefreshState {
    #[default]
    Cached,
    Fresh,
    Unavailable,
}

/// Discovery is independent of selectors and optional automatic upgrades. Known
/// signed policy is enforced even while offline or while another checker runs.
pub(crate) fn refresh_policy(
    context: &ContextPaths,
    offline: bool,
    check_updates: bool,
    transfer: Transfer,
) -> Result<PolicyRefresh> {
    let cli = refresh_product(context, "cli", offline, check_updates, transfer)?;
    if let Some(index) = catalog::index(context, "cli", true)?
        && let Err(error) = engines::purge_quarantined(context, &index)
    {
        eprintln!(
            "uapkg: Could not finish quarantined CLI cleanup; execution remains blocked for those versions. {error:#}"
        );
    }
    let launcher = refresh_product(context, "launcher", offline, check_updates, transfer)?;
    if let Some(index) = catalog::index(context, "launcher", true)?
        && let Err(error) = crate::updater::purge_quarantined(context, &index)
    {
        eprintln!("uapkg: Could not finish quarantined launcher cleanup. {error:#}");
    }
    Ok(PolicyRefresh { cli, launcher })
}

fn refresh_product(
    context: &ContextPaths,
    product: &str,
    offline: bool,
    check_updates: bool,
    transfer: Transfer,
) -> Result<RefreshState> {
    refresh_product_with(context, product, offline, check_updates, transfer, || {
        catalog::refresh_index(context, product, transfer)
    })
}

fn refresh_product_with(
    context: &ContextPaths,
    product: &str,
    offline: bool,
    check_updates: bool,
    transfer: Transfer,
    refresh: impl FnOnce() -> Result<Index>,
) -> Result<RefreshState> {
    catalog::index(context, product, true)?;
    if offline {
        return Ok(RefreshState::Cached);
    }
    let directory = if product == "cli" {
        cli_directory(context)
    } else {
        launcher_directory(context)
    };
    let Some(_attempt) = try_lock(&directory.join("check.lock"))? else {
        return Ok(RefreshState::Cached);
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let update_path = directory.join("check.json");
    // The existing clock also covers safety on upgrades from older launchers
    // and after explicit update commands. Quiet checks advance only policy.json.
    if recent_check(&update_path, now) {
        return Ok(RefreshState::Cached);
    }
    if transfer.check_budget().is_err() {
        return Ok(RefreshState::Unavailable);
    }
    if check_updates {
        record_check(&update_path, now)?;
    } else {
        let policy_path = directory.join("policy.json");
        if recent_check(&policy_path, now) {
            return Ok(RefreshState::Cached);
        }
        record_check(&policy_path, now)?;
    }
    match refresh() {
        Ok(_) if check_updates => Ok(RefreshState::Fresh),
        Ok(_) => Ok(RefreshState::Cached),
        Err(error) if crate::github::network_unavailable(&error) => Ok(RefreshState::Unavailable),
        Err(error) => {
            Err(error).with_context(|| format!("Could not verify {product} release policy."))
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    last_attempt: u64,
    #[serde(flatten, default)]
    extra_fields: ExtraFields,
}

pub fn launcher_directory(context: &ContextPaths) -> PathBuf {
    let executable = context
        .executable
        .canonicalize()
        .unwrap_or_else(|_| context.executable.clone());
    let installation: String = Sha256::digest(executable.as_os_str().as_encoded_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    context
        .home
        .join("catalog/launcher/checks")
        .join(installation)
}

pub fn cli_directory(context: &ContextPaths) -> PathBuf {
    context.home.join("catalog/cli/checks")
}

/// Persist attempts before contacting the server so a failed check is also
/// throttled. Ordinary invocations can continue while another process updates.
pub fn claim(directory: &Path, force: bool) -> Result<Option<File>> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    claim_at(directory, force, now)
}

fn claim_at(directory: &Path, force: bool, now: u64) -> Result<Option<File>> {
    let lock_path = directory.join("check.lock");
    let guard = if force {
        lock(&lock_path)?
    } else {
        let Some(guard) = try_lock(&lock_path)? else {
            return Ok(None);
        };
        guard
    };
    let path = directory.join("check.json");
    if !force && recent_check(&path, now) {
        return Ok(None);
    }
    record_check(&path, now)?;
    Ok(Some(guard))
}

fn recent_check(path: &Path, now: u64) -> bool {
    read_json::<Check>(path).is_ok_and(|check| {
        now.checked_sub(check.last_attempt)
            .is_some_and(|elapsed| elapsed < DAY)
    })
}

fn record_check(path: &Path, now: u64) -> Result<()> {
    let check = Check {
        last_attempt: now,
        extra_fields: ExtraFields::new(),
    };
    atomic_json(path, &preserve_json_fields(path, &check)?)
}

pub(crate) fn maintain_cli(
    context: &ContextPaths,
    resolution: &mut Resolution,
    auto_update: bool,
    refreshed: RefreshState,
    minimum_age: MinimumReleaseAge,
    transfer: Transfer,
) -> Option<InstalledEngine> {
    if refreshed == RefreshState::Unavailable {
        return None;
    }
    let index = catalog::index(context, "cli", true).ok().flatten()?;
    maintain_cli_selected(
        context,
        resolution,
        auto_update && refreshed == RefreshState::Fresh,
        &index,
        minimum_age,
        release_age::now(),
        |version, index| engines::install_cli_update(context, version, index, transfer),
    )
}

#[cfg(test)]
fn maintain_cli_with(
    context: &ContextPaths,
    resolution: &mut Resolution,
    auto_update: bool,
    refresh: impl FnOnce() -> Result<Index>,
    install: impl FnOnce(&str, &Index) -> Result<InstalledEngine>,
) -> Option<InstalledEngine> {
    let guard = claim(&cli_directory(context), false).ok().flatten();
    let fresh = guard.as_ref().and_then(|_| refresh().ok());
    let can_install = auto_update && fresh.is_some();
    let index = fresh.or_else(|| catalog::index(context, "cli", true).ok().flatten())?;
    maintain_cli_selected(
        context,
        resolution,
        can_install,
        &index,
        MinimumReleaseAge::parse("0"),
        release_age::now(),
        install,
    )
}

fn maintain_cli_selected(
    context: &ContextPaths,
    resolution: &mut Resolution,
    can_install: bool,
    index: &Index,
    minimum_age: MinimumReleaseAge,
    now: Option<jiff::Timestamp>,
    install: impl FnOnce(&str, &Index) -> Result<InstalledEngine>,
) -> Option<InstalledEngine> {
    // Never reintroduce a revoked active version after required fallback.
    if let Ok(Some(active)) = catalog::active_version(context, "cli", "latest")
        && index.ensure_runnable(&active).is_ok()
    {
        resolution.version = active;
    }
    let latest = index.aliases.get("latest")?;
    let published_version = exact_version(latest).ok()?;
    let current = exact_version(&resolution.version).ok()?;
    if !published_version.cmp_precedence(&current).is_gt() {
        return None;
    }

    let platform = platform().ok()?;
    let mut available = automatic_candidate(
        index,
        "latest",
        &resolution.version,
        platform,
        minimum_age,
        now,
    );
    let mut prepared = None;
    if can_install && let Some(next) = available {
        let update = Resolution {
            requested: "latest".into(),
            version: next.into(),
            messages: vec![],
            cli_latest: Some(catalog::CliLatest::Automatic {
                previous: resolution.version.clone(),
            }),
        };
        match install(next, index).and_then(|installed| {
            catalog::activate(context, "cli", &update)?;
            Ok(installed)
        }) {
            Ok(installed) => {
                let active = catalog::active_version(context, "cli", "latest").ok()??;
                let previous = std::mem::replace(&mut resolution.version, active);
                if resolution.version != next {
                    // A different selection won while this download was in flight.
                    return None;
                }
                notices::status(format_args!("uapkg: CLI updated {previous} -> {next}."));
                prepared = (installed.engine.version == resolution.version).then_some(installed);
                available = None;
                if next == latest {
                    return prepared;
                }
            }
            Err(error) if transfer::timed_out(&error) => {
                report_update_timeout("CLI", next, &resolution.version);
                return None;
            }
            Err(error) => resolution.messages.push(Notice::Warning(format!(
                "Could not automatically update the UAPKG CLI. {error:#}"
            ))),
        }
    }
    let published = index.release(latest)?;
    let notice = if !published.files.iter().any(|file| file == platform) {
        format!("The published latest CLI {latest} is unavailable for {platform}.")
    } else if !minimum_age.eligible(&published.date, now) {
        format!(
            "The published latest CLI {latest} is within the current minimum release age. This command uses CLI {}. To install it now, run `uapkg version install latest --min-release-age=0`.",
            resolution.version
        )
    } else {
        format!(
            "A new UAPKG CLI update is available. {} -> {latest}. Run `uapkg version install latest` to update the global latest selection.",
            resolution.version
        )
    };
    resolution.messages.push(Notice::Info(notice));
    if let Some(next) = available
        && next != latest
    {
        resolution.messages.push(Notice::Info(format!(
            "The newest CLI eligible under the current settings is {next}."
        )));
    }
    prepared
}

pub(crate) fn report_update_timeout(product: &str, available: &str, current: &str) {
    notices::status(format_args!(
        "uapkg: {product} {available} is available, but the download took too long. Continuing with {product} {current}."
    ));
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::bail;

    #[test]
    fn daily_policy_checks_are_independent_of_selectors_and_offline_never_refreshes() {
        let directory = tempfile::tempdir().unwrap();
        let context = ContextPaths {
            home: directory.path().join("profile"),
            executable: directory.path().join("uapkg"),
            receipt: None,
        };
        let index = catalog::cache_moderated_fixture(&context, "cli");
        let transfer = Transfer::automatic();
        assert_eq!(
            refresh_product_with(&context, "cli", true, true, transfer, || panic!(
                "Offline policy must use signed cached state"
            ))
            .unwrap(),
            RefreshState::Cached
        );
        assert!(!cli_directory(&context).exists());
        let mut safety_refreshed = false;
        assert_eq!(
            refresh_product_with(&context, "cli", false, false, transfer, || {
                safety_refreshed = true;
                Ok(index.clone())
            })
            .unwrap(),
            RefreshState::Cached
        );
        assert!(safety_refreshed);
        assert!(cli_directory(&context).join("policy.json").is_file());
        assert!(!cli_directory(&context).join("check.json").exists());
        assert_eq!(
            refresh_product_with(&context, "cli", false, false, transfer, || panic!(
                "Repeated safety checks must be paced"
            ))
            .unwrap(),
            RefreshState::Cached
        );
        assert_eq!(
            refresh_product_with(&context, "cli", false, true, transfer, || Ok(index)).unwrap(),
            RefreshState::Fresh
        );
        assert_eq!(
            refresh_product_with(&context, "cli", false, true, transfer, || panic!(
                "Policy refresh must be daily"
            ))
            .unwrap(),
            RefreshState::Cached
        );
        assert!(
            refresh_product_with(&context, "launcher", false, true, transfer, || bail!(
                "invalid signature"
            ))
            .is_err()
        );
        assert_eq!(
            refresh_product_with(&context, "launcher", false, false, transfer, || panic!(
                "A failed attempt is also paced"
            ))
            .unwrap(),
            RefreshState::Cached
        );
    }

    fn cli_fixture(root: &Path) -> (ContextPaths, Resolution, Index) {
        let context = ContextPaths {
            home: root.to_owned(),
            executable: root.join("uapkg"),
            receipt: None,
        };
        let active = Resolution {
            requested: "latest".into(),
            version: "1.9.0".into(),
            messages: vec![],
            cli_latest: None,
        };
        let mut index: Index =
            serde_json::from_str(include_str!("../../tools/release/fixtures/index.json")).unwrap();
        index
            .releases
            .iter_mut()
            .find(|release| release.version == index.aliases["latest"])
            .unwrap()
            .files = vec![platform().unwrap().into()];
        index.validate("cli").unwrap();
        catalog::activate(&context, "cli", &active).unwrap();
        (context, active, index)
    }

    fn installed_fixture(root: &Path, version: &str) -> Result<InstalledEngine> {
        Ok(InstalledEngine {
            root: root.join(version),
            engine: crate::model::Engine {
                schema_version: 1,
                version: version.into(),
                platform: platform()?.into(),
                kind: "sea".into(),
                executable: "uapkg".into(),
                args: vec![],
                extra_fields: ExtraFields::new(),
            },
        })
    }

    #[test]
    fn failed_discovery_and_download_timeouts_leave_a_healthy_active_cli_usable() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let (context, mut active, index) = cli_fixture(directory.path());
        let transfer = Transfer::automatic();
        let timeout = || std::io::Error::new(std::io::ErrorKind::TimedOut, "slow fixture");
        let discovery = refresh_product_with(&context, "cli", false, true, transfer, || {
            Err(timeout().into())
        })?;
        assert_eq!(discovery, RefreshState::Unavailable);
        assert!(
            maintain_cli(
                &context,
                &mut active,
                true,
                discovery,
                MinimumReleaseAge::parse("0"),
                transfer
            )
            .is_none()
        );
        assert!(active.messages.is_empty());

        let mut attempted = false;
        assert!(
            maintain_cli_selected(
                &context,
                &mut active,
                true,
                &index,
                MinimumReleaseAge::parse("0"),
                release_age::now(),
                |_, _| {
                    attempted = true;
                    Err(timeout().into())
                }
            )
            .is_none()
        );
        assert!(attempted);
        assert!(
            active.messages.is_empty(),
            "The timeout is reported immediately and should not produce a second footer."
        );
        assert_eq!(active.version, "1.9.0");
        assert_eq!(
            catalog::active_version(&context, "cli", "latest")?.as_deref(),
            Some("1.9.0")
        );
        Ok(())
    }

    #[test]
    fn checks_are_due_daily_and_manual_attempts_reset_the_interval() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path();
        let first = claim_at(path, false, 10)?.unwrap();
        assert!(claim_at(path, false, 10 + DAY)?.is_none());
        drop(first);
        assert!(claim_at(path, false, 10 + DAY - 1)?.is_none());
        assert!(claim_at(path, false, 10 + DAY)?.is_some());
        assert!(claim_at(path, true, 20 + DAY)?.is_some());
        assert!(claim_at(path, false, 19 + 2 * DAY)?.is_none());
        assert!(claim_at(path, false, 20 + 2 * DAY)?.is_some());
        // A clock correction must not suppress checks until a future date.
        assert!(claim_at(path, false, 1)?.is_some());
        Ok(())
    }

    #[test]
    fn check_writeback_preserves_unknown_fields_during_due_forced_and_repair_writes() -> Result<()>
    {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("check.json");
        let future = serde_json::json!({"nested":[null, false, {"keep":"value"}]});
        atomic_json(
            &path,
            &serde_json::json!({"lastAttempt":10,"future":future}),
        )?;
        let before = std::fs::read(&path)?;
        assert!(claim_at(directory.path(), false, 11)?.is_none());
        assert_eq!(std::fs::read(&path)?, before);
        drop(claim_at(directory.path(), false, 10 + DAY)?.unwrap());
        let check: Check = read_json(&path)?;
        assert_eq!(check.last_attempt, 10 + DAY);
        assert_eq!(check.extra_fields["future"], future);
        drop(claim_at(directory.path(), true, 12)?.unwrap());
        assert_eq!(read_json::<Check>(&path)?.extra_fields["future"], future);

        atomic_json(
            &path,
            &serde_json::json!({"lastAttempt":"invalid","future":future}),
        )?;
        assert!(read_json::<Check>(&path).is_err());
        drop(claim_at(directory.path(), false, 13)?.unwrap());
        let check: Check = read_json(&path)?;
        assert_eq!(check.last_attempt, 13);
        assert_eq!(check.extra_fields["future"], future);
        std::fs::write(&path, b"malformed JSON")?;
        drop(claim_at(directory.path(), true, 14)?.unwrap());
        assert_eq!(read_json::<Check>(&path)?.last_attempt, 14);
        assert!(serde_json::from_value::<Check>(serde_json::json!({"future":true})).is_err());
        Ok(())
    }

    #[test]
    fn disabled_and_failed_cli_updates_keep_the_active_version() -> Result<()> {
        for auto_update in [false, true] {
            let directory = tempfile::tempdir()?;
            let (context, mut active, index) = cli_fixture(directory.path());
            let mut attempted = false;
            assert!(
                maintain_cli_with(
                    &context,
                    &mut active,
                    auto_update,
                    || Ok(index),
                    |_, _| {
                        attempted = true;
                        bail!("Artifact verification failed.")
                    },
                )
                .is_none()
            );
            assert_eq!(attempted, auto_update);
            assert_eq!(active.version, "1.9.0");
            assert!(active.messages.iter().any(
                |notice| matches!(notice, Notice::Info(text) if text.contains("1.9.0 -> 2.0.0"))
            ));
            assert_eq!(
                active
                    .messages
                    .iter()
                    .any(|notice| matches!(notice, Notice::Warning(_))),
                auto_update
            );
            assert_eq!(
                catalog::active_version(&context, "cli", "latest")?.as_deref(),
                Some("1.9.0")
            );
            assert!(
                maintain_cli_with(
                    &context,
                    &mut active,
                    auto_update,
                    || panic!("A failed attempt must wait until the next interval"),
                    |_, _| panic!("An optional install requires fresh metadata"),
                )
                .is_none()
            );
        }
        Ok(())
    }

    #[test]
    fn cli_update_advances_the_active_version_only_after_installing() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let (context, mut active, index) = cli_fixture(directory.path());
        let config = context.home.join("config.json");
        let settings = r#"{"launcher":{"defaultCliVersion":"latest"}}"#;
        std::fs::write(&config, settings)?;
        let installed = maintain_cli_with(
            &context,
            &mut active,
            true,
            || Ok(index),
            |version, _| {
                assert_eq!(
                    catalog::active_version(&context, "cli", "latest")?.as_deref(),
                    Some("1.9.0")
                );
                installed_fixture(directory.path(), version)
            },
        )
        .unwrap();
        assert_eq!(active.version, "2.0.0");
        assert_eq!(installed.engine.version, active.version);
        assert_eq!(std::fs::read_to_string(config)?, settings);
        // An in-flight invocation retaining the old version cannot undo this update.
        catalog::activate(
            &context,
            "cli",
            &Resolution {
                requested: "latest".into(),
                version: "1.9.0".into(),
                messages: vec![],
                cli_latest: None,
            },
        )?;
        assert_eq!(
            catalog::active_version(&context, "cli", "latest")?.as_deref(),
            Some("2.0.0")
        );
        Ok(())
    }

    #[test]
    fn a_pending_automatic_download_defers_to_a_concurrent_explicit_downgrade() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let (context, mut active, index) = cli_fixture(directory.path());
        let prepared = maintain_cli_with(
            &context,
            &mut active,
            true,
            || Ok(index),
            |next, _| {
                assert_eq!(next, "2.0.0");
                let explicit = Resolution {
                    requested: "latest".into(),
                    version: "1.8.0".into(),
                    messages: vec![],
                    cli_latest: Some(catalog::CliLatest::Selected {
                        previous: Some("1.9.0".into()),
                    }),
                };
                catalog::activate(&context, "cli", &explicit)?;
                installed_fixture(directory.path(), next)
            },
        );
        // Preparation opens the winning version when maintenance returns no prepared engine.
        assert!(prepared.is_none());
        assert_eq!(active.version, "1.8.0");
        assert!(active.messages.is_empty());
        assert_eq!(
            catalog::active_version(&context, "cli", "latest")?.as_deref(),
            Some("1.8.0")
        );
        Ok(())
    }

    #[test]
    fn cli_maintenance_installs_an_eligible_intermediate_and_keeps_latest_intent() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let (context, mut active, mut index) = cli_fixture(directory.path());
        index
            .releases
            .iter_mut()
            .find(|release| release.version == "2.0.0")
            .unwrap()
            .date = "2026-11-18T12:00:00Z".into();
        index.releases.push(catalog::Release {
            version: "1.10.0".into(),
            date: "2026-11-15T12:00:00Z".into(),
            files: vec![platform()?.into()],
            yanked: None,
            quarantined: None,
            extra_fields: ExtraFields::new(),
        });
        let now = Some("2026-11-18T12:00:00Z".parse().unwrap());
        let age = MinimumReleaseAge::parse("3d");
        assert!(
            maintain_cli_selected(
                &context,
                &mut active,
                false,
                &index,
                age,
                now,
                |_, _| panic!("Automatic installation is disabled")
            )
            .is_none()
        );
        assert!(active.messages.contains(&Notice::Info(
            "The newest CLI eligible under the current settings is 1.10.0.".into()
        )));
        active.messages.clear();
        let installed = maintain_cli_selected(
            &context,
            &mut active,
            true,
            &index,
            age,
            now,
            |version, _| {
                assert_eq!(version, "1.10.0");
                installed_fixture(directory.path(), version)
            },
        )
        .unwrap();
        assert_eq!(installed.engine.version, "1.10.0");
        assert_eq!(active.version, "1.10.0");
        assert_eq!(active.requested, "latest");
        assert_eq!(index.aliases["latest"], "2.0.0");
        let holdback = Notice::Info("The published latest CLI 2.0.0 is within the current minimum release age. This command uses CLI 1.10.0. To install it now, run `uapkg version install latest --min-release-age=0`.".into());
        assert_eq!(active.messages, [holdback]);
        let after_upgrade = std::mem::take(&mut active.messages);
        assert!(
            maintain_cli_selected(
                &context,
                &mut active,
                true,
                &index,
                age,
                now,
                |_, _| panic!(
                    "A young latest must not replace the already installed eligible version"
                ),
            )
            .is_none()
        );
        assert_eq!(active.version, "1.10.0");
        assert_eq!(active.messages, after_upgrade);
        Ok(())
    }
}

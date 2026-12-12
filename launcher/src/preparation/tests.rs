use super::PreparedCli;
use crate::{
    catalog::{self, Resolution},
    engines, maintenance,
    model::{Engine, Receipt, Settings, platform},
    notices::Notice,
    routing::Invocation,
    storage::{ContextPaths, atomic_json},
    update_policy::UpdatePolicy,
};
use anyhow::{Result, bail};
use serde_json::json;
use std::{
    cell::Cell,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
};

fn prepare_with(
    context: &ContextPaths,
    invocation: &Invocation,
    settings: &Settings,
    cwd: &Path,
    resolve: impl FnOnce(&str, bool, bool) -> Result<Resolution>,
    maintain: impl FnOnce(&mut Resolution) -> Option<engines::InstalledEngine>,
    install: impl FnOnce(&str, bool, &str) -> Result<engines::InstalledEngine>,
) -> Result<PreparedCli> {
    let policy =
        UpdatePolicy::for_invocation(invocation, crate::diagnostics::requested(&invocation.args));
    super::prepare_with(
        context,
        invocation,
        settings,
        cwd,
        resolve,
        policy.check.then_some(maintain),
        install,
    )
}

fn context(root: &Path) -> ContextPaths {
    ContextPaths {
        home: root.join("profile"),
        executable: root.join("uapkg"),
        receipt: None,
    }
}

fn invocation(args: &[&str], offline: bool) -> Result<Invocation> {
    let mut invocation = Invocation::parse(args.iter().map(OsString::from).collect())?;
    // These unit tests provide the parsed policy explicitly without mutating
    // process-wide environment variables used by other tests.
    invocation.offline = offline;
    Ok(invocation)
}

fn settings(context: &ContextPaths, default: Option<&str>) -> Result<Settings> {
    let mut value =
        json!({"launcher":{"autoUpdate":{"minimumReleaseAge":"0"}},"unrelated":"preserved"});
    if let Some(default) = default {
        value["launcher"]["defaultCliVersion"] = json!(default);
    }
    atomic_json(&context.home.join("config.json"), &value)?;
    context.settings()
}

fn project(root: &Path, pin: Option<&str>) -> Result<PathBuf> {
    let cwd = root.join("project");
    let mut value = json!({"kind":"project","unrelated":"preserved"});
    if let Some(pin) = pin {
        value["uapkgVersion"] = json!(pin);
    }
    atomic_json(&cwd.join("uapkg.json"), &value)?;
    Ok(cwd)
}

fn stage_engine(stage: &Path, version: &str) -> Result<PathBuf> {
    let root = stage.join("engine");
    fs::create_dir_all(&root)?;
    let executable = if cfg!(windows) {
        "engine.exe"
    } else {
        "engine"
    };
    fs::copy(std::env::current_exe()?, root.join(executable))?;
    atomic_json(
        &root.join("engine.json"),
        &Engine {
            schema_version: 1,
            version: version.into(),
            platform: platform()?.into(),
            kind: "sea".into(),
            executable: executable.into(),
            args: vec![],
            extra_fields: Default::default(),
        },
    )?;
    Ok(root)
}

fn published(context: &ContextPaths) -> Result<()> {
    for (name, bytes, signature) in [
        (
            "index.json",
            include_str!("../../../tools/release/fixtures/index.json"),
            include_str!("../../../tools/release/fixtures/index.json.minisig"),
        ),
        (
            "replacements.json",
            include_str!("../../../tools/release/fixtures/replacements.json"),
            include_str!("../../../tools/release/fixtures/replacements.json.minisig"),
        ),
    ] {
        atomic_json(
            &context
                .home
                .join("catalog/cli")
                .join(format!("{name}.verified.json")),
            &json!({"bytes":bytes,"signature":signature}),
        )?;
    }
    Ok(())
}

#[test]
fn diagnostics_and_commands_install_the_selected_missing_engine_online() -> Result<()> {
    for (args, pin, expected, reason) in [
        (
            vec!["whoami", "--debug-info"],
            Some("2.0.0"),
            "1.2.3",
            "global-command",
        ),
        (
            vec!["install", "--debug-info"],
            Some("2.0.0"),
            "2.0.0",
            "project-pin",
        ),
        (
            vec!["install", "--debug-info"],
            None,
            "1.2.3",
            "global-default",
        ),
        (
            vec!["--cli-version", "3.0.0", "--debug-info"],
            Some("2.0.0"),
            "3.0.0",
            "override",
        ),
        (
            vec!["--debug-info", "--cli-version", "3.0.0"],
            Some("2.0.0"),
            "3.0.0",
            "override",
        ),
        (
            vec!["whoami", "--cli-version=3.0.0", "--debug-info"],
            Some("2.0.0"),
            "3.0.0",
            "override",
        ),
        (
            vec!["install", "--cli-version=3.0.0"],
            Some("2.0.0"),
            "3.0.0",
            "override",
        ),
        (
            vec!["whoami", "--cli-version=3.0.0"],
            Some("2.0.0"),
            "3.0.0",
            "override",
        ),
        (vec!["install"], Some("2.0.0"), "2.0.0", "project-pin"),
        (
            vec!["launcher-update", "--debug-info"],
            Some("2.0.0"),
            "1.2.3",
            "global-command",
        ),
    ] {
        let directory = tempfile::tempdir()?;
        let context = context(directory.path());
        let mut settings = settings(&context, Some("1.2.3"))?;
        settings.auto_cli_update = false;
        settings.auto_launcher_update = false;
        let cwd = project(directory.path(), pin)?;
        let invocation = invocation(&args, false)?;
        let downloads = Cell::new(0);
        let prepared = prepare_with(
            &context,
            &invocation,
            &settings,
            &cwd,
            |requested, offline, explicit| {
                assert_eq!(requested, expected);
                assert!(!offline, "{args:?}");
                catalog::resolve(&context, "cli", requested, true, explicit)
            },
            |_| panic!("Exact selections must not run latest maintenance"),
            |version, offline, explanation| {
                assert!(!offline, "{args:?}");
                assert!(explanation.contains(expected));
                engines::install_cached(&context, version, offline, |stage| {
                    downloads.set(downloads.get() + 1);
                    stage_engine(stage, version)
                })
            },
        )?;
        assert_eq!(downloads.get(), 1, "{args:?}");
        assert_eq!(prepared.selection.reason, reason, "{args:?}");
        assert_eq!(prepared.selection.version, expected);
        assert_eq!(prepared.installed.engine.version, expected);
        assert!(prepared.installed.root.join(".installed.json").is_file());
        assert_eq!(engines::list(&context)?, [expected]);
    }
    Ok(())
}

#[test]
fn cached_engines_are_reused_online_and_offline_without_a_downloader() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let mut context = context(directory.path());
    context.receipt = Some(Receipt {
        schema_version: 1,
        install_method: "standalone".into(),
        default_cli_version: Some("1.2.3".into()),
        development: None,
        extra_fields: Default::default(),
    });
    let settings = settings(&context, Some("1.2.3"))?;
    let installed = engines::install_cached(&context, "1.2.3", false, |stage| {
        stage_engine(stage, "1.2.3")
    })?;
    for offline in [false, true] {
        let invocation = invocation(&["--debug-info"], offline)?;
        let prepared = prepare_with(
            &context,
            &invocation,
            &settings,
            directory.path(),
            |requested, passed_offline, explicit| {
                assert_eq!(passed_offline, offline);
                catalog::resolve(&context, "cli", requested, true, explicit)
            },
            |_| panic!("Diagnostics must skip optional maintenance"),
            |version, passed_offline, _| {
                assert_eq!(passed_offline, offline);
                engines::install_cached(&context, version, passed_offline, |_| {
                    panic!("A valid cached engine must not invoke a downloader")
                })
            },
        )?;
        assert_eq!(prepared.installed.root, installed.root);
        assert_eq!(prepared.selection.reason, "global-default");
    }
    Ok(())
}

#[test]
fn installed_latest_does_not_rediscover_a_missing_catalog_after_a_daily_check() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let settings = settings(&context, Some("latest"))?;
    engines::install_cached(&context, "1.9.0", false, |stage| {
        stage_engine(stage, "1.9.0")
    })?;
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
    assert!(catalog::index(&context, "cli", true)?.is_none());
    let prepared = prepare_with(
        &context,
        &invocation(&["install"], false)?,
        &settings,
        directory.path(),
        |selector, offline, explicit| {
            assert!(!offline);
            catalog::resolve(&context, "cli", selector, offline, explicit)
        },
        |_| None,
        |version, _, _| Ok(engines::installed(&context, version)?.unwrap()),
    )?;
    assert_eq!(prepared.installed.engine.version, "1.9.0");
    assert!(catalog::index(&context, "cli", true)?.is_none());
    Ok(())
}

#[test]
fn reusing_an_installed_default_does_not_overwrite_a_concurrent_selection() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let settings = settings(&context, Some("latest"))?;
    let installed = engines::install_cached(&context, "1.9.5", false, |stage| {
        stage_engine(stage, "1.9.5")
    })?;
    let state = context.home.join("catalog/cli/resolutions.json");
    atomic_json(&state, &json!({"active":{"latest":"1.9.5"}}))?;
    let prepared = prepare_with(
        &context,
        &invocation(&["--version"], true)?,
        &settings,
        directory.path(),
        |selector, offline, explicit| {
            catalog::resolve(&context, "cli", selector, offline, explicit)
        },
        |_| panic!("Version output must skip automatic maintenance"),
        |_, _, _| {
            // A concurrent explicit selection finishes while this invocation opens its engine.
            atomic_json(&state, &json!({"active":{"latest":"1.9.4"}}))?;
            Ok(installed)
        },
    )?;
    assert_eq!(prepared.installed.engine.version, "1.9.5");
    assert_eq!(
        catalog::active_version(&context, "cli", "latest")?.as_deref(),
        Some("1.9.4")
    );
    Ok(())
}

#[test]
fn diagnostics_bootstrap_latest_when_the_remembered_engine_is_missing() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let settings = settings(&context, Some("latest"))?;
    catalog::cache_moderated_fixture(&context, "cli");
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
    let installed = engines::install_cached(&context, "1.9.0", false, |stage| {
        stage_engine(stage, "1.9.0")
    })?;
    assert!(installed.root.starts_with(&context.home));
    fs::remove_dir_all(&installed.root)?;
    let invocation = invocation(&["--debug-info"], false)?;
    let prepared = prepare_with(
        &context,
        &invocation,
        &settings,
        directory.path(),
        |requested, _, explicit| catalog::resolve(&context, "cli", requested, true, explicit),
        |_| panic!("Diagnostics must skip optional updates"),
        |version, offline, _| {
            assert_eq!(version, "1.7.0");
            assert!(!offline);
            engines::install_cached(&context, version, offline, |stage| {
                stage_engine(stage, version)
            })
        },
    )?;
    assert_eq!(prepared.installed.engine.version, "1.7.0");
    assert_eq!(
        catalog::active_version(&context, "cli", "latest")?.as_deref(),
        Some("1.7.0")
    );
    assert!(!maintenance::cli_directory(&context).exists());
    Ok(())
}

#[test]
fn explicit_latest_selections_bypass_the_installed_default() -> Result<()> {
    for (args, pin, expected, maintenance_expected) in [
        (vec!["install"], None, "1.6.0", true),
        (vec!["--debug-info"], None, "1.6.0", false),
        (
            vec!["install", "--cli-version=latest"],
            None,
            "1.7.0",
            false,
        ),
        (vec!["install"], Some("latest"), "1.7.0", false),
        (
            vec!["install", "--debug-info"],
            Some("latest"),
            "1.7.0",
            false,
        ),
    ] {
        let directory = tempfile::tempdir()?;
        let context = context(directory.path());
        let settings = settings(&context, Some("latest"))?;
        let cwd = project(directory.path(), pin)?;
        catalog::cache_moderated_fixture(&context, "cli");
        engines::install_cached(&context, "1.6.0", false, |stage| {
            stage_engine(stage, "1.6.0")
        })?;
        catalog::activate(
            &context,
            "cli",
            &Resolution {
                requested: "latest".into(),
                version: "1.6.0".into(),
                messages: vec![],
                cli_latest: None,
            },
        )?;
        let invocation = invocation(&args, false)?;
        let maintained = Cell::new(false);
        let prepared = prepare_with(
            &context,
            &invocation,
            &settings,
            &cwd,
            |requested, _, explicit| {
                assert_eq!(explicit, expected == "1.7.0", "{args:?}");
                catalog::resolve(&context, "cli", requested, true, explicit)
            },
            |_| {
                maintained.set(true);
                None
            },
            |version, offline, _| {
                assert_eq!(version, expected, "{args:?}");
                engines::install_cached(&context, version, offline, |stage| {
                    stage_engine(stage, version)
                })
            },
        )?;
        assert_eq!(prepared.installed.engine.version, expected, "{args:?}");
        assert_eq!(maintained.get(), maintenance_expected, "{args:?}");
        assert_eq!(
            catalog::index(&context, "cli", true)?.unwrap().aliases["latest"],
            "1.7.0"
        );
    }
    Ok(())
}

#[test]
fn initial_bootstrap_ignores_stale_tracking_and_disabled_automatic_updates() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let mut settings = settings(&context, Some("latest"))?;
    settings.auto_cli_update = false;
    catalog::cache_moderated_fixture(&context, "cli");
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
    let invocation = invocation(&["install"], false)?;
    let prepared = prepare_with(
        &context,
        &invocation,
        &settings,
        directory.path(),
        |requested, _, explicit| {
            assert!(!explicit);
            catalog::resolve(&context, "cli", requested, true, explicit)
        },
        |_| panic!("Initial installation must not run automatic updates"),
        |version, offline, _| {
            assert_eq!(version, "1.7.0");
            engines::install_cached(&context, version, offline, |stage| {
                stage_engine(stage, version)
            })
        },
    )?;
    assert_eq!(prepared.installed.engine.version, "1.7.0");
    // Required acquisition itself must never claim an optional update check.
    assert!(
        !maintenance::cli_directory(&context)
            .join("check.json")
            .exists()
    );
    Ok(())
}

#[test]
fn a_damaged_remembered_installation_is_reported_before_bootstrap() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let settings = settings(&context, Some("latest"))?;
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
    fs::create_dir_all(context.cache_dir("1.9.0", platform()?)?)?;
    let invocation = invocation(&["install"], false)?;
    let result = prepare_with(
        &context,
        &invocation,
        &settings,
        directory.path(),
        |selector, _, explicit| catalog::resolve(&context, "cli", selector, true, explicit),
        |_| panic!("A corrupt installation must not trigger an automatic update"),
        |_, _, _| panic!("A corrupt installation must not be silently replaced"),
    );
    assert!(result.is_err());
    Ok(())
}

#[test]
fn missing_quarantined_engines_still_follow_required_fallback() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let settings = settings(&context, Some("latest"))?;
    catalog::cache_moderated_fixture(&context, "cli");
    atomic_json(
        &context.home.join("catalog/cli/resolutions.json"),
        &json!({"active":{"latest":"1.7.2"}}),
    )?;
    let invocation = invocation(&["install"], false)?;
    let prepared = prepare_with(
        &context,
        &invocation,
        &settings,
        directory.path(),
        |requested, _, explicit| {
            assert!(
                !explicit,
                "Moderation recovery must preserve the requested release"
            );
            catalog::resolve(&context, "cli", requested, true, explicit)
        },
        |_| panic!("Required recovery must not use optional updates"),
        |version, offline, _| {
            assert_eq!(version, "1.7.0");
            engines::install_cached(&context, version, offline, |stage| {
                stage_engine(stage, version)
            })
        },
    )?;
    assert_eq!(prepared.installed.engine.version, "1.7.0");
    assert!(
        prepared
            .resolution
            .messages
            .iter()
            .any(|notice| matches!(notice, Notice::Warning(text) if text.contains("quarantined")))
    );
    Ok(())
}

#[test]
fn overriding_the_release_age_runs_latest_once_without_changing_the_default_activation()
-> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let mut settings = settings(&context, Some("latest"))?;
    settings.minimum_release_age = crate::release_age::MinimumReleaseAge::BeyondTimestampRange;
    settings.auto_cli_update = false;
    catalog::cache_moderated_fixture(&context, "cli");
    for version in ["1.6.0", "1.7.0"] {
        engines::cache_engine_fixture(&context, version);
    }
    let tracking = context.home.join("catalog/cli/resolutions.json");
    atomic_json(&tracking, &json!({"active":{"latest":"1.6.0"}}))?;
    let before = fs::read(&tracking)?;
    for (args, expected) in [
        (vec!["--version", "--min-release-age=0"], "1.7.0"),
        (vec!["--version"], "1.6.0"),
    ] {
        let invocation = invocation(&args, true)?;
        let prepared = super::prepare(
            &context,
            &invocation,
            &settings,
            directory.path(),
            maintenance::RefreshState::Cached,
            &UpdatePolicy::for_invocation(&invocation, false),
            crate::transfer::Transfer::explicit(),
        )?;
        assert_eq!(prepared.installed.engine.version, expected);
        assert_eq!(fs::read(&tracking)?, before);
    }
    Ok(())
}

#[test]
fn delegated_latest_uses_the_effective_cooldown_on_quiet_commands() -> Result<()> {
    for (args, pin) in [
        (vec!["--debug-info"], None),
        (vec!["--version", "--cli-version=latest"], None),
        (vec!["install", "--json"], Some("latest")),
    ] {
        let directory = tempfile::tempdir()?;
        let context = context(directory.path());
        settings(&context, Some("latest"))?;
        let cwd = project(directory.path(), pin)?;
        atomic_json(
            &cwd.join(".uapkg/config.json"),
            &json!({"launcher":{"autoUpdate":{"minimumReleaseAge":"999999999999999999999d"}}}),
        )?;
        let effective = context.settings_at(&cwd, uapkg_slim_config::Scope::Effective)?;
        catalog::cache_moderated_fixture(&context, "cli");
        let invocation = invocation(&args, true)?;
        let result = super::prepare(
            &context,
            &invocation,
            &effective,
            &cwd,
            maintenance::RefreshState::Cached,
            &UpdatePolicy::for_invocation(
                &invocation,
                crate::diagnostics::requested(&invocation.args),
            ),
            crate::transfer::Transfer::explicit(),
        );
        let error = result
            .err()
            .expect("latest must respect the project cooldown");
        assert!(
            error.to_string().contains("--min-release-age=0"),
            "{error:#}"
        );
        assert!(catalog::active_version(&context, "cli", "latest")?.is_none());
    }
    Ok(())
}

#[test]
fn diagnostics_activate_aliases_only_after_a_successful_installation() -> Result<()> {
    for (args, default, pin, requested, expected) in [
        (vec!["--debug-info"], "latest", None, "latest", "1.7.0"),
        (
            vec!["install", "--debug-info"],
            "1.2.3",
            Some("2.1.0-beta"),
            "2.1.0-beta",
            "2.1.0-beta.10",
        ),
        (
            vec!["--cli-version=latest", "--debug-info"],
            "1.2.3",
            None,
            "latest",
            "1.7.0",
        ),
    ] {
        let directory = tempfile::tempdir()?;
        let context = context(directory.path());
        let settings = settings(&context, Some(default))?;
        let cwd = project(directory.path(), pin)?;
        if requested == "latest" {
            catalog::cache_moderated_fixture(&context, "cli");
        } else {
            published(&context)?;
        }
        let invocation = invocation(&args, false)?;
        let prepared = prepare_with(
            &context,
            &invocation,
            &settings,
            &cwd,
            |selector, offline, explicit| {
                assert_eq!(selector, requested);
                assert!(!offline);
                catalog::resolve(&context, "cli", selector, true, explicit)
            },
            |_| panic!("Diagnostics must skip optional latest updates"),
            |version, offline, _| {
                assert_eq!(version, expected);
                assert!(!offline);
                assert_eq!(catalog::active_version(&context, "cli", requested)?, None);
                engines::install_cached(&context, version, offline, |stage| {
                    assert_eq!(catalog::active_version(&context, "cli", requested)?, None);
                    stage_engine(stage, version)
                })
            },
        )?;
        assert_eq!(prepared.resolution.requested, requested);
        assert_eq!(prepared.selection.version, expected);
        assert_eq!(prepared.installed.engine.version, expected);
        assert_eq!(
            catalog::active_version(&context, "cli", requested)?.as_deref(),
            Some(expected)
        );
        assert!(!maintenance::cli_directory(&context).exists());
    }
    Ok(())
}

#[test]
fn failed_acquisition_preserves_selections_and_never_substitutes_a_cached_engine() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let settings = settings(&context, Some("1.2.3"))?;
    let cwd = project(directory.path(), Some("2.1.0-beta"))?;
    published(&context)?;
    catalog::activate(
        &context,
        "cli",
        &Resolution {
            requested: "2.1.0-beta".into(),
            version: "2.1.0-beta.1".into(),
            messages: vec![],
            cli_latest: None,
        },
    )?;
    engines::install_cached(&context, "1.2.3", false, |stage| {
        stage_engine(stage, "1.2.3")
    })?;
    let paths = [
        context.home.join("config.json"),
        cwd.join("uapkg.json"),
        context.home.join("catalog/cli/resolutions.json"),
    ];
    let before = paths
        .iter()
        .map(fs::read)
        .collect::<std::io::Result<Vec<_>>>()?;
    let invocation = invocation(&["install", "--debug-info"], false)?;
    let downloads = Cell::new(0);
    let error = prepare_with(
        &context,
        &invocation,
        &settings,
        &cwd,
        |requested, offline, explicit| {
            assert!(!offline);
            catalog::resolve(&context, "cli", requested, true, explicit)
        },
        |_| panic!("A project pin must not run global latest maintenance"),
        |version, offline, _| {
            assert_eq!(version, "2.1.0-beta.10");
            engines::install_cached(&context, version, offline, |stage| {
                downloads.set(downloads.get() + 1);
                fs::write(stage.join("partial-download"), b"incomplete")?;
                bail!("The selected engine download failed")
            })
        },
    )
    .err()
    .expect("The selected version must fail without falling back");
    assert!(error.to_string().contains("download failed"));
    assert_eq!(downloads.get(), 1);
    assert_eq!(
        paths
            .iter()
            .map(fs::read)
            .collect::<std::io::Result<Vec<_>>>()?,
        before
    );
    assert_eq!(engines::list(&context)?, ["1.2.3"]);
    assert_eq!(fs::read_dir(context.home.join("staging"))?.count(), 0);
    Ok(())
}

#[test]
fn preview_replacements_install_the_published_target_instead_of_a_cached_preview() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let context = context(directory.path());
    let settings = settings(&context, Some("1.2.3"))?;
    let cwd = project(directory.path(), Some("2.0.0-alpha.1"))?;
    published(&context)?;
    engines::install_cached(&context, "2.0.0-alpha.1", false, |stage| {
        stage_engine(stage, "2.0.0-alpha.1")
    })?;
    let invocation = invocation(&["install", "--debug-info"], false)?;
    let prepared = prepare_with(
        &context,
        &invocation,
        &settings,
        &cwd,
        |requested, offline, explicit| {
            assert!(!offline);
            catalog::resolve(&context, "cli", requested, true, explicit)
        },
        |_| panic!("Exact preview selections must not run latest maintenance"),
        |version, offline, reason| {
            assert_eq!(version, "2.0.0");
            assert!(reason.contains("2.0.0-alpha.1"));
            engines::install_cached(&context, version, offline, |stage| {
                stage_engine(stage, version)
            })
        },
    )?;
    assert_eq!(prepared.installed.engine.version, "2.0.0");
    assert!(
        matches!(&prepared.resolution.messages[0], Notice::Info(text) if text.contains("2.0.0-alpha.1 -> 2.0.0"))
    );
    Ok(())
}

#[test]
fn offline_diagnostics_resolve_cached_policy_but_never_download_missing_engines() -> Result<()> {
    for (args, pin, default) in [
        (vec!["--debug-info", "--offline"], None, "1.2.3"),
        (
            vec!["install", "--debug-info", "--offline"],
            Some("2.0.0"),
            "1.2.3",
        ),
        (
            vec!["--cli-version=3.0.0", "--debug-info", "--offline"],
            None,
            "1.2.3",
        ),
        (vec!["--debug-info", "--offline"], None, "latest"),
        (
            vec!["install", "--debug-info", "--offline"],
            Some("2.0.0-alpha.1"),
            "1.2.3",
        ),
    ] {
        let directory = tempfile::tempdir()?;
        let context = context(directory.path());
        let settings = settings(&context, Some(default))?;
        let cwd = project(directory.path(), pin)?;
        if default == "latest" {
            catalog::cache_moderated_fixture(&context, "cli");
        } else {
            published(&context)?;
        }
        let invocation = invocation(&args, true)?;
        let error = prepare_with(
            &context,
            &invocation,
            &settings,
            &cwd,
            |requested, offline, explicit| {
                assert!(offline);
                catalog::resolve(&context, "cli", requested, offline, explicit)
            },
            |_| panic!("Offline diagnostics must skip optional maintenance"),
            |version, offline, _| {
                assert!(offline);
                engines::install_cached(&context, version, offline, |_| {
                    panic!("Offline mode must not invoke a downloader")
                })
            },
        )
        .err()
        .expect("A missing offline engine must fail");
        assert!(
            error
                .to_string()
                .contains("Offline mode prevents downloading")
        );
        assert!(engines::list(&context)?.is_empty());
        assert!(!context.home.join("staging").exists());
        assert!(!context.home.join("catalog/cli/resolutions.json").exists());
        assert!(!maintenance::cli_directory(&context).exists());
    }
    Ok(())
}

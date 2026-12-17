use crate::{catalog::selector, release_age::MinimumReleaseAge};
use anyhow::{Context, Result, bail, ensure};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, PartialEq, Eq)]
pub enum Scope {
    Launcher,
    Global,
    Project,
}

#[derive(Debug)]
pub struct Invocation {
    pub args: Vec<OsString>,
    pub command: Option<String>,
    pub command_index: Option<usize>,
    pub override_version: Option<String>,
    minimum_release_age_override: Option<(String, MinimumReleaseAge)>,
    pub offline: bool,
    /// Offsets into the delegated argv and only the launcher switches removed there.
    pub retry_flags: Vec<(usize, Vec<String>)>,
}

/// String-valued options whose following argument must never be interpreted
/// as a launcher command or launcher-owned switch.
pub(crate) fn cli_option_takes_value(text: &str) -> bool {
    matches!(
        text,
        "--workspace"
            | "--registry"
            | "--config"
            | "--branch"
            | "--commit"
            | "--subdirectory"
            | "--name"
            | "--min-release-age"
            | "--minReleaseAge"
    )
}

impl Invocation {
    pub fn parse(input: Vec<OsString>) -> Result<Self> {
        let mut args = Vec::new();
        let mut retry_flags = Vec::new();
        let mut override_version = None;
        let mut minimum_release_age_override = None;
        let mut release_age_tokens = None;
        let mut iter = input.into_iter();
        let mut option_value = false;
        let mut offline = std::env::var_os("UAPKG_OFFLINE").is_some_and(|value| value == "1");
        while let Some(arg) = iter.next() {
            if arg == "--" {
                args.push(arg);
                args.extend(iter);
                break;
            }
            let text = arg.to_str().unwrap_or_default();
            if option_value {
                option_value = false;
                args.push(arg);
                continue;
            }
            if text == "--offline" {
                offline = true;
                retry_flags.push((args.len(), vec![text.to_owned()]));
                continue;
            }
            let (name, inline) = text
                .split_once('=')
                .map_or((text, None), |(name, value)| (name, Some(value)));
            if matches!(name, "--min-release-age" | "--minReleaseAge") {
                ensure!(
                    minimum_release_age_override.is_none(),
                    "Specify --min-release-age only once."
                );
                let start = args.len();
                let value = if let Some(value) = inline {
                    let value = value.to_owned();
                    args.push(arg);
                    value
                } else {
                    let value = iter
                        .next()
                        .context("--min-release-age requires a duration.")?
                        .into_string()
                        .map_err(|_| {
                            anyhow::anyhow!("--min-release-age requires a UTF-8 duration.")
                        })?;
                    args.push(arg);
                    args.push(OsString::from(&value));
                    value
                };
                let age = MinimumReleaseAge::from_override(&value)?;
                minimum_release_age_override = Some((value, age));
                release_age_tokens = Some(start..args.len());
                continue;
            }
            if text == "--cli-version" || text.starts_with("--cli-version=") {
                ensure!(
                    override_version.is_none(),
                    "Specify --cli-version only once."
                );
                let value = if let Some(value) = text.strip_prefix("--cli-version=") {
                    value.to_owned()
                } else {
                    iter.next()
                        .context("--cli-version requires a version selector.")?
                        .into_string()
                        .map_err(|_| anyhow::anyhow!("CLI versions must be UTF-8."))?
                };
                selector(&value)?;
                let tokens = if text == "--cli-version" {
                    vec![text.to_owned(), value.clone()]
                } else {
                    vec![text.to_owned()]
                };
                retry_flags.push((args.len(), tokens));
                override_version = Some(value);
            } else {
                if cli_option_takes_value(text) {
                    option_value = true;
                }
                args.push(arg);
            }
        }
        let mut command_index = None;
        let mut skip_value = false;
        for (index, arg) in args.iter().enumerate() {
            if skip_value {
                skip_value = false;
                continue;
            }
            let text = arg.to_str().unwrap_or_default();
            if text == "--" {
                break;
            }
            // These are existing string-valued CLI options. Unknown options are
            // left untouched so future project CLI versions can interpret them.
            if cli_option_takes_value(text) {
                skip_value = true;
                continue;
            }
            if !text.starts_with('-') {
                command_index = Some(index);
                break;
            }
        }
        let command = command_index.and_then(|index| args[index].to_str().map(str::to_owned));
        // Verification and local shard generation must also avoid launcher downloads.
        if matches!(command.as_deref(), Some("vendor" | "sync")) {
            offline = true;
        }
        // Package resolvers consume the same option. Keep its original spelling
        // and position for them. Older CLIs can still run unrelated commands.
        if let Some(range) = release_age_tokens
            && (!matches!(
                command.as_deref(),
                Some("add" | "install" | "update" | "remove" | "link" | "unlink")
            ) || crate::diagnostics::requested(&args))
        {
            if let Some(index) = &mut command_index
                && *index >= range.end
            {
                *index -= range.len();
            }
            for (offset, _) in &mut retry_flags {
                if *offset >= range.end {
                    *offset -= range.len();
                }
            }
            args.drain(range);
        }
        Ok(Self {
            args,
            command,
            command_index,
            override_version,
            minimum_release_age_override,
            offline,
            retry_flags,
        })
    }

    pub(crate) fn minimum_release_age_arg(&self) -> Option<&str> {
        self.minimum_release_age_override
            .as_ref()
            .map(|(value, _)| value.as_str())
    }

    pub(crate) fn minimum_release_age(&self, configured: MinimumReleaseAge) -> MinimumReleaseAge {
        self.minimum_release_age_override
            .as_ref()
            .map_or(configured, |(_, age)| *age)
    }

    pub fn scope(&self) -> Scope {
        match self.command.as_deref() {
            Some("launcher" | "version" | "launcher-update") => Scope::Launcher,
            Some("login" | "logout" | "whoami") => Scope::Global,
            _ => Scope::Project,
        }
    }

    pub fn command_args(&self) -> Result<Vec<String>> {
        let index = self.command_index.context("Expected a launcher command.")?;
        ensure!(
            index == 0,
            "Place launcher commands before other arguments."
        );
        ensure!(
            self.override_version.is_none()
                || (self.command.as_deref() == Some("version")
                    && (self.args[index + 1..] == [OsString::from("current")]
                        || self.args[index + 1..] == [OsString::from("list")])),
            "--cli-version only applies to delegated CLI commands, version current, and version list."
        );
        self.args[index + 1..]
            .iter()
            .map(|s| {
                s.to_str()
                    .map(str::to_owned)
                    .context("Launcher arguments must be UTF-8.")
            })
            .collect()
    }
}

#[derive(Debug)]
pub struct Project {
    pub manifest: PathBuf,
    pub version: Option<String>,
}

#[derive(Debug)]
pub enum ProjectSelection {
    None,
    Unpinned,
    Pinned(String),
}

impl ProjectSelection {
    pub fn diagnostic(&self) -> (&'static str, Option<String>) {
        match self {
            Self::None => ("none", None),
            Self::Unpinned => ("unpinned", None),
            Self::Pinned(version) => ("pinned", Some(version.clone())),
        }
    }
}

pub struct VersionSelection {
    pub version: String,
    pub reason: &'static str,
    pub project: Option<ProjectSelection>,
}

impl VersionSelection {
    pub(crate) fn uses_default_latest(&self) -> bool {
        self.version == "latest" && matches!(self.reason, "global-default" | "global-command")
    }

    pub(crate) fn install_reason(&self, resolved: &str) -> String {
        let selection = match self.reason {
            "override" => format!("The --cli-version option selects UAPKG CLI {resolved}"),
            "project-pin" if self.version == resolved => {
                format!("The project uses UAPKG CLI {resolved}")
            }
            "project-pin" => format!(
                "The project's UAPKG CLI selection ({}) resolves to {resolved}",
                self.version
            ),
            _ => format!("The config default selects UAPKG CLI {resolved}"),
        };
        format!("{selection}, which is not currently installed.")
    }
}

pub fn discover_project(cwd: &Path) -> Result<Option<Project>> {
    for directory in cwd.ancestors() {
        let manifest = directory.join("uapkg.json");
        let content = match fs::read(&manifest) {
            Ok(content) => content,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("Could not read {}.", manifest.display()));
            }
        };
        let value: serde_json::Value = serde_json::from_slice(&content)
            .with_context(|| format!("Invalid JSON in {}.", manifest.display()))?;
        match value.get("kind").and_then(|v| v.as_str()) {
            Some("plugin" | "shard") => continue,
            Some("project") => {
                let version = match value.get("uapkgVersion") {
                    None => None,
                    Some(serde_json::Value::String(version)) => {
                        selector(version).with_context(|| {
                            format!("Invalid uapkgVersion in {}.", manifest.display())
                        })?;
                        Some(version.clone())
                    }
                    Some(_) => bail!(
                        "uapkgVersion in {} must be a CLI version selector.",
                        manifest.display()
                    ),
                };
                return Ok(Some(Project { manifest, version }));
            }
            _ => bail!(
                "{} must declare kind: project, plugin or shard.",
                manifest.display()
            ),
        }
    }
    Ok(None)
}

pub fn select(
    invocation: &Invocation,
    scope: Scope,
    cwd: &Path,
    default: Option<&str>,
) -> Result<VersionSelection> {
    ensure!(
        scope != Scope::Launcher,
        "Launcher management does not select a CLI."
    );
    if let Some(version) = &invocation.override_version {
        return Ok(VersionSelection {
            version: version.clone(),
            reason: "override",
            project: None,
        });
    }
    let project = if scope == Scope::Project {
        match discover_project(cwd)? {
            Some(Project {
                version: Some(version),
                ..
            }) => {
                return Ok(VersionSelection {
                    version: version.clone(),
                    reason: "project-pin",
                    project: Some(ProjectSelection::Pinned(version)),
                });
            }
            Some(_) => Some(ProjectSelection::Unpinned),
            None => Some(ProjectSelection::None),
        }
    } else {
        None
    };
    let version = default
        .context("No default CLI version is configured. Run `uapkg version default latest`.")?;
    selector(version)?;
    Ok(VersionSelection {
        version: version.to_owned(),
        reason: if scope == Scope::Global {
            "global-command"
        } else {
            "global-default"
        },
        project,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shard_sync_uses_only_an_installed_engine() -> Result<()> {
        for args in [vec!["sync"], vec!["--cli-version=latest", "sync", "--json"]] {
            let invocation = Invocation::parse(args.into_iter().map(OsString::from).collect())?;
            assert!(invocation.offline);
            assert_eq!(invocation.command.as_deref(), Some("sync"));
            assert_eq!(invocation.scope(), Scope::Project);
        }
        Ok(())
    }

    #[test]
    fn vendor_verification_never_installs_an_engine() -> Result<()> {
        let parse = |args: &[&str]| Invocation::parse(args.iter().map(OsString::from).collect());
        let invocation = parse(&["--json", "vendor", "verify", "--index"])?;
        assert!(invocation.offline);
        assert_eq!(invocation.command.as_deref(), Some("vendor"));
        Ok(())
    }

    #[test]
    fn minimum_release_age_is_shared_only_with_package_resolvers() -> Result<()> {
        let parse = |args: &[&str]| Invocation::parse(args.iter().map(OsString::from).collect());
        for name in ["add", "install", "update", "remove", "link", "unlink"] {
            let parsed = parse(&[
                "--offline",
                "--min-release-age",
                "1d",
                "--cli-version=latest",
                name,
                "--",
                "--min-release-age=3d",
            ])?;
            assert_eq!(parsed.command.as_deref(), Some(name));
            assert_eq!(parsed.minimum_release_age_arg(), Some("1d"));
            assert_eq!(
                parsed.minimum_release_age(MinimumReleaseAge::ZERO),
                MinimumReleaseAge::parse("1d")
            );
            assert_eq!(
                parsed.args,
                [
                    "--min-release-age",
                    "1d",
                    name,
                    "--",
                    "--min-release-age=3d"
                ]
                .map(OsString::from)
            );
            assert_eq!(
                parsed.retry_flags,
                [
                    (0, vec!["--offline".into()]),
                    (2, vec!["--cli-version=latest".into()])
                ]
            );
        }
        for (args, expected) in [
            (
                vec!["--min-release-age", "0", "version", "current"],
                vec!["version", "current"],
            ),
            (
                vec!["version", "install", "latest", "--min-release-age=0"],
                vec!["version", "install", "latest"],
            ),
            (vec!["--version", "--min-release-age=0"], vec!["--version"]),
            (vec!["--minReleaseAge", "0", "--version"], vec!["--version"]),
            (
                vec!["install", "--min-release-age=0", "--debug-info"],
                vec!["install", "--debug-info"],
            ),
            (vec!["whoami", "--min-release-age=0"], vec!["whoami"]),
        ] {
            let parsed = parse(&args)?;
            assert_eq!(parsed.minimum_release_age_arg(), Some("0"));
            assert_eq!(
                parsed.args,
                expected.iter().map(OsString::from).collect::<Vec<_>>()
            );
            if parsed.command.as_deref() == Some("version") {
                assert_eq!(parsed.command_args()?, &expected[1..]);
            }
        }
        for args in [
            vec!["add", "--name", "--min-release-age=1d"],
            vec!["install", "--", "--min-release-age=1d"],
        ] {
            let parsed = parse(&args)?;
            assert!(parsed.minimum_release_age_arg().is_none());
            assert_eq!(
                parsed.args,
                args.iter().map(OsString::from).collect::<Vec<_>>()
            );
        }
        for args in [
            vec!["install", "--min-release-age"],
            vec!["--minReleaseAge=1d", "install", "--min-release-age", "2d"],
            vec!["--min-release-age=bad", "whoami"],
        ] {
            assert!(parse(&args).is_err(), "{args:?}");
        }
        Ok(())
    }

    #[test]
    fn git_option_values_do_not_change_launcher_routing() -> Result<()> {
        for flag in ["--branch", "--commit", "--subdirectory", "--name"] {
            for value in ["version", "launcher", "--offline", "--cli-version"] {
                let args: Vec<OsString> = [flag, value, "add", "https://example.test/repo"]
                    .iter()
                    .map(OsString::from)
                    .collect();
                let parsed = Invocation::parse(args.clone())?;
                assert_eq!(parsed.args, args);
                assert_eq!(parsed.command.as_deref(), Some("add"));
                assert_eq!(parsed.scope(), Scope::Project);
                assert!(parsed.override_version.is_none());
            }
        }
        Ok(())
    }

    #[test]
    fn install_reason_explains_the_selection_and_exact_download() -> Result<()> {
        let project = tempfile::tempdir()?;
        let manifest = project.path().join("uapkg.json");
        let reason = |args: &[&str], resolved_version: &str| -> Result<String> {
            let invocation = Invocation::parse(args.iter().copied().map(OsString::from).collect())?;
            let selection = select(
                &invocation,
                invocation.scope(),
                project.path(),
                Some("latest"),
            )?;
            Ok(selection.install_reason(resolved_version))
        };
        let global =
            "The config default selects UAPKG CLI 1.7.0, which is not currently installed.";

        fs::write(&manifest, r#"{"kind":"project"}"#)?;
        assert_eq!(reason(&["install"], "1.7.0")?, global);

        fs::write(&manifest, r#"{"kind":"project","uapkgVersion":"1.7.0"}"#)?;
        assert_eq!(
            reason(&["install"], "1.7.0")?,
            "The project uses UAPKG CLI 1.7.0, which is not currently installed."
        );
        assert_eq!(reason(&["whoami"], "1.7.0")?, global);

        for selector in ["latest", "1.7.0-beta.1"] {
            fs::write(
                &manifest,
                serde_json::json!({"kind":"project","uapkgVersion":selector}).to_string(),
            )?;
            assert_eq!(
                reason(&["install"], "1.7.0")?,
                format!(
                    "The project's UAPKG CLI selection ({selector}) resolves to 1.7.0, which is not currently installed."
                )
            );
        }
        assert_eq!(
            reason(&["install", "--cli-version=latest"], "1.7.0")?,
            "The --cli-version option selects UAPKG CLI 1.7.0, which is not currently installed."
        );
        Ok(())
    }
}

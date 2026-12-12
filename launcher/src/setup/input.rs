use crate::{catalog, github, release_age::MinimumReleaseAge, storage::ContextPaths};
use anyhow::{Context, Result, bail, ensure};
use std::{
    cell::LazyCell,
    ffi::OsString,
    fs::OpenOptions,
    io::{self, BufRead, IsTerminal, Write},
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Action {
    Install,
    Repair,
    Uninstall,
}

pub(super) struct Options {
    pub action: Action,
    pub directory: PathBuf,
    pub version: Option<String>,
    pub minimum_release_age: Option<MinimumReleaseAge>,
    pub yes: bool,
    pub skip_path: bool,
    pub enable_path: bool,
    pub adopt: bool,
    pub adopt_version: Option<String>,
    pub offline: bool,
}

pub(super) fn installer_name(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    let stem = name.strip_suffix(".exe").unwrap_or(&name);
    if stem == "uapkg-init" {
        return true;
    }
    let suffix = stem.strip_prefix("uapkg-init").unwrap_or_default();
    suffix
        .trim_start()
        .strip_prefix('(')
        .and_then(|rest| rest.strip_suffix(')'))
        .or_else(|| suffix.strip_prefix('-'))
        .is_some_and(|digits| {
            !digits.is_empty() && digits.bytes().all(|digit| digit.is_ascii_digit())
        })
}

pub(super) fn parse(action: Action, directory: PathBuf, args: &[OsString]) -> Result<Options> {
    let mut options = Options {
        action,
        directory,
        version: None,
        minimum_release_age: None,
        yes: false,
        skip_path: false,
        enable_path: false,
        adopt: false,
        adopt_version: None,
        offline: std::env::var_os("UAPKG_OFFLINE").is_some_and(|v| v == "1"),
    };
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let text = arg.to_str().context("Installer options must use UTF-8.")?;
        let (key, inline) = text
            .split_once('=')
            .map_or((text, None), |(k, v)| (k, Some(v)));
        let mut value = || -> Result<OsString> {
            match inline {
                Some(value) if !value.is_empty() => Ok(OsString::from(value)),
                None => args
                    .next()
                    .filter(|v| !v.is_empty() && !v.to_string_lossy().starts_with("--"))
                    .cloned()
                    .with_context(|| format!("{key} requires a value.")),
                _ => bail!("{key} requires a value."),
            }
        };
        match (key, inline) {
            ("--yes" | "-y", None) => options.yes = true,
            ("--offline", None) => options.offline = true,
            ("--install-dir", _) => options.directory = value()?.into(),
            ("--cli-version", _) if action != Action::Uninstall => {
                ensure!(
                    options.version.is_none(),
                    "Specify --cli-version only once."
                );
                let version = value()?
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("CLI versions must use UTF-8."))?;
                crate::catalog::selector(&version)?;
                options.version = Some(version);
            }
            ("--min-release-age" | "--minReleaseAge", _) if action != Action::Uninstall => {
                ensure!(
                    options.minimum_release_age.is_none(),
                    "Specify --min-release-age only once."
                );
                let duration = value()?;
                options.minimum_release_age = Some(MinimumReleaseAge::from_override(
                    duration
                        .to_str()
                        .context("--min-release-age must use UTF-8.")?,
                )?);
            }
            ("--no-modify-path", None) if action != Action::Uninstall => options.skip_path = true,
            ("--adopt", None) if action == Action::Install => options.adopt = true,
            ("--adopt-version", _) if action == Action::Install => {
                let version = value()?
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("Launcher versions must use UTF-8."))?;
                crate::model::exact_version(&version)?;
                options.adopt_version = Some(version);
            }
            _ => bail!("Unknown option {text}. Use --help to see the installer options."),
        }
    }
    ensure!(
        options.adopt || options.adopt_version.is_none(),
        "--adopt-version requires --adopt."
    );
    Ok(options)
}

pub(super) fn help(action: Action) {
    let command = match action {
        Action::Install => "setup",
        Action::Repair => "repair",
        Action::Uninstall => "uninstall",
    };
    println!("uapkg launcher {command} [--yes] [--install-dir <directory>]");
    if action != Action::Uninstall {
        println!(
            "  --cli-version <selector>     Install and select a global CLI version\n  --min-release-age <duration>  Set the minimum CLI release age for this run (0 disables the cooldown)\n  --no-modify-path             Skip PATH changes\n  --offline                    Use locally verified release state"
        );
    }
    if action == Action::Install {
        println!("  --adopt                    Adopt an authenticated manual standalone launcher");
        println!(
            "  --adopt-version <version>  Verify an older manual launcher before replacing it"
        );
    }
    println!("  --yes                      Accept defaults without prompting");
}

fn prompt(reader: &mut impl BufRead, output: &mut impl Write, message: &str) -> Result<String> {
    write!(output, "{message} ")?;
    output.flush()?;
    let mut line = String::new();
    ensure!(
        reader.read_line(&mut line)? > 0,
        "Installation cancelled at end of input."
    );
    Ok(line.trim().to_owned())
}

fn terminal() -> Result<Box<dyn BufRead>> {
    Ok(if io::stdin().is_terminal() {
        Box::new(io::stdin().lock())
    } else {
        // A piped install script consumes stdin. Read interactive answers from the controlling terminal.
        let path = if cfg!(windows) { "CONIN$" } else { "/dev/tty" };
        let terminal = OpenOptions::new()
            .read(true)
            .open(path)
            .context("A terminal is required. Pass --yes for unattended operation.")?;
        ensure!(
            terminal.is_terminal(),
            "A terminal is required. Pass --yes for unattended operation."
        );
        Box::new(io::BufReader::new(terminal))
    })
}

pub(super) fn confirm_adoption(options: &mut Options, target: &Path) -> Result<bool> {
    if options.yes {
        return Ok(options.adopt);
    }
    let mut reader = terminal()?;
    let mut output = io::stderr();
    if !options.adopt {
        eprintln!(
            "A manual launcher exists at {}. Adopting it allows setup to replace and uninstall that executable after verifying its release.",
            target.display()
        );
        if !matches!(
            prompt(&mut reader, &mut output, "Adopt this launcher? [y/N]")?
                .to_ascii_lowercase()
                .as_str(),
            "y" | "yes"
        ) {
            return Ok(false);
        }
        options.adopt = true;
    }
    if options.adopt_version.is_none() {
        let answer = prompt(
            &mut reader,
            &mut output,
            &format!(
                "Which official launcher version did you install? [{}]",
                crate::model::VERSION
            ),
        )?;
        if !answer.is_empty() {
            crate::model::exact_version(&answer)?;
            options.adopt_version = Some(answer);
        }
    }
    Ok(true)
}

fn latest_note(context: &ContextPaths, offline: bool) -> Option<String> {
    if !offline {
        match github::preview_index("cli") {
            Ok(index) => {
                return Some(format!(
                    "published latest is {}",
                    index.target("latest").ok()?
                ));
            }
            Err(error) if !github::network_unavailable(&error) => return None,
            Err(_) => {}
        }
    }
    let index = catalog::index(context, "cli", true).ok()??;
    Some(format!(
        "cached index lists {} as latest",
        index.target("latest").ok()?
    ))
}

pub(super) fn confirm(
    options: &mut Options,
    default: &str,
    config_file: Option<&Path>,
    context: &ContextPaths,
) -> Result<bool> {
    if options.yes {
        return Ok(true);
    }
    let mut reader = terminal()?;
    let mut output = io::stderr();
    if options.action == Action::Uninstall {
        eprintln!(
            "Remove the managed launcher from {}? Your CLI cache, configuration and credentials will be retained.",
            options.directory.display()
        );
        return Ok(matches!(
            prompt(&mut reader, &mut output, "[y/N]")?
                .to_ascii_lowercase()
                .as_str(),
            "y" | "yes"
        ));
    }
    let offline = options.offline;
    choose_install_options(
        options,
        default,
        config_file,
        || latest_note(context, offline),
        &mut reader,
        &mut output,
    )
}

fn choose_install_options(
    options: &mut Options,
    default: &str,
    config_file: Option<&Path>,
    fetch_latest: impl FnOnce() -> Option<String>,
    reader: &mut impl BufRead,
    output: &mut impl Write,
) -> Result<bool> {
    let verb = if options.action == Action::Repair {
        "Repair"
    } else {
        "Install"
    };
    let latest = LazyCell::new(fetch_latest);
    let mut source = if options.version.is_some() {
        Some("set by --cli-version".to_owned())
    } else {
        config_file.map(|file| format!("set by {}", file.display()))
    };
    loop {
        let selected = options.version.as_deref().unwrap_or(default);
        writeln!(output, "\n{verb} UAPKG in {}", options.directory.display())?;
        write!(output, "Global CLI selector: {selected}")?;
        if let Some(source) = &source {
            write!(output, " ({source}")?;
            if selected != "latest"
                && let Some(latest) = latest.as_deref()
            {
                write!(output, "; {latest}")?;
            }
            write!(output, ")")?;
        }
        writeln!(output)?;
        writeln!(
            output,
            "Persistent PATH changes: {}",
            if options.skip_path { "skip" } else { "enable" }
        )?;
        let choice = prompt(
            reader,
            output,
            &format!("1) {verb}   2) Customize   3) Cancel  [1]"),
        )?;
        match choice.to_ascii_lowercase().as_str() {
            "" | "1" | "install" | "repair" => return Ok(true),
            "3" | "cancel" | "q" => return Ok(false),
            "2" | "customize" => {
                let directory = prompt(reader, output, "Installation directory (Enter to keep):")?;
                if !directory.is_empty() {
                    options.directory = directory.into();
                }
                let version = prompt(
                    reader,
                    output,
                    &format!(
                        "Global CLI selector [{selected}] (Enter to keep. Use \"latest\" for the newest eligible stable CLI):"
                    ),
                )?;
                if !version.is_empty() {
                    crate::catalog::selector(&version)?;
                    options.version = Some(version);
                    source = Some("selected in Customize".to_owned());
                }
                let path = prompt(reader, output, "Configure PATH? (y/n, Enter to keep):")?;
                match path.to_ascii_lowercase().as_str() {
                    "y" | "yes" => {
                        options.skip_path = false;
                        options.enable_path = true;
                    }
                    "n" | "no" => {
                        options.skip_path = true;
                        options.enable_path = false;
                    }
                    "" => {}
                    _ => writeln!(output, "Expected y or n; keeping the previous setting.")?,
                }
            }
            _ => writeln!(output, "Enter 1, 2, or 3.")?,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preview(
        options: &mut Options,
        default: &str,
        config_file: Option<&Path>,
        answers: &str,
        latest: impl FnOnce() -> Option<String>,
    ) -> String {
        let mut output = Vec::new();
        assert!(
            choose_install_options(
                options,
                default,
                config_file,
                latest,
                &mut answers.as_bytes(),
                &mut output
            )
            .unwrap()
        );
        String::from_utf8(output).unwrap()
    }

    #[test]
    fn release_age_accepts_both_spellings_on_setup_and_repair() {
        for action in [Action::Install, Action::Repair] {
            for args in [
                vec!["--min-release-age=1w2d".into()],
                vec!["--min-release-age".into(), "1w2d".into()],
            ] {
                assert_eq!(
                    parse(action, "bin".into(), &args)
                        .unwrap()
                        .minimum_release_age,
                    Some(MinimumReleaseAge::parse("1w2d"))
                );
            }
            for args in [
                vec!["--min-release-age=".into()],
                vec!["--min-release-age".into(), "--yes".into()],
                vec!["--min-release-age=-1d".into()],
                vec!["--min-release-age=0".into(), "--min-release-age=2d".into()],
            ] {
                assert!(parse(action, "bin".into(), &args).is_err(), "{args:?}");
            }
        }
        assert!(
            parse(
                Action::Uninstall,
                "bin".into(),
                &["--min-release-age=0".into()]
            )
            .is_err()
        );
    }

    #[test]
    fn preview_explains_a_configured_default_and_an_explicit_override() {
        let config = Path::new("profile/config.json");
        let mut options = parse(Action::Repair, "bin".into(), &[]).unwrap();
        let text = preview(&mut options, "1.7.0", Some(config), "2\n\n\n\n1\n", || {
            Some("published latest is 1.8.1".into())
        });
        assert_eq!(
            text.matches(
                "Global CLI selector: 1.7.0 (set by profile/config.json; published latest is 1.8.1)"
            )
            .count(),
            2
        );
        assert!(text.contains(r#"Global CLI selector [1.7.0] (Enter to keep. Use "latest" for the newest eligible stable CLI):"#));
        assert!(options.version.is_none());

        let mut options = parse(
            Action::Install,
            "bin".into(),
            &["--cli-version=1.8.1".into()],
        )
        .unwrap();
        let text = preview(&mut options, "1.7.0", Some(config), "1\n", || {
            Some("published latest is 1.8.1".into())
        });
        assert!(text.contains(
            "Global CLI selector: 1.8.1 (set by --cli-version; published latest is 1.8.1)"
        ));
        assert!(!text.contains("profile/config.json"));
    }

    #[test]
    fn latest_needs_no_lookup_until_customize_selects_a_pin() {
        let mut options = parse(Action::Install, "bin".into(), &[]).unwrap();
        let text = preview(&mut options, "latest", None, "1\n", || {
            panic!("unexpected lookup")
        });
        assert!(text.contains("Global CLI selector: latest\n"));
        assert!(options.version.is_none());

        let text = preview(
            &mut options,
            "latest",
            None,
            "2\n\n1.7.0\n\n2\n\nlatest\n\n1\n",
            || None,
        );
        assert!(text.contains("Global CLI selector: 1.7.0 (selected in Customize)"));
        assert!(text.contains("Global CLI selector: latest (selected in Customize)"));
        assert_eq!(options.version.as_deref(), Some("latest"));

        let mut options = parse(Action::Install, "bin".into(), &[]).unwrap();
        let text = preview(
            &mut options,
            "latest",
            Some(Path::new("config.json")),
            "1\n",
            || panic!("unexpected lookup"),
        );
        assert!(text.contains("Global CLI selector: latest (set by config.json)"));
    }

    #[test]
    fn offline_preview_only_reports_an_authenticated_latest_alias() {
        let root = tempfile::tempdir().unwrap();
        let context = ContextPaths {
            home: root.path().join(".uapkg"),
            executable: root.path().join("uapkg-init"),
            receipt: None,
        };
        assert!(latest_note(&context, true).is_none());
        assert!(!context.home.exists());
        catalog::cache_moderated_fixture(&context, "cli");
        assert_eq!(
            latest_note(&context, true).as_deref(),
            Some("cached index lists 1.7.0 as latest")
        );
        let cache = context.home.join("catalog/cli/index.json.verified.json");
        let tampered = std::fs::read_to_string(&cache)
            .unwrap()
            .replace("1.7.0", "9.9.9");
        std::fs::write(cache, tampered).unwrap();
        assert!(latest_note(&context, true).is_none());
    }

    #[test]
    fn only_installer_names_enable_filename_dispatch() {
        for name in [
            "uapkg-init",
            "uapkg-init.exe",
            "uapkg-init (21).exe",
            "uapkg-init(2).exe",
            "uapkg-init-1.exe",
        ] {
            assert!(installer_name(Path::new(name)));
        }
        for name in [
            "uapkg.exe",
            "uapkg",
            "uapkg-init (abc).exe",
            "uapkg-init-custom.exe",
            "uapkg-init (1).exe.bak",
        ] {
            assert!(!installer_name(Path::new(name)));
        }
    }
}

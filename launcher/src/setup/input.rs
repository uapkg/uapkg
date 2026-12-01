use anyhow::{Context, Result, bail, ensure};
use std::{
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
            "  --cli-version <selector>   Install and select a global CLI version\n  --no-modify-path           Skip PATH changes\n  --offline                  Use locally verified release state"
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

fn prompt(reader: &mut impl BufRead, message: &str) -> Result<String> {
    eprint!("{message} ");
    io::stderr().flush()?;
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
    if !options.adopt {
        eprintln!(
            "A manual launcher exists at {}. Adopting it allows setup to replace and uninstall that executable after verifying its release.",
            target.display()
        );
        if !matches!(
            prompt(&mut reader, "Adopt this launcher? [y/N]")?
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

pub(super) fn confirm(options: &mut Options, default: &str) -> Result<bool> {
    if options.yes {
        return Ok(true);
    }
    let mut reader = terminal()?;
    if options.action == Action::Uninstall {
        eprintln!(
            "Remove the managed launcher from {}? Your CLI cache, configuration and credentials will be retained.",
            options.directory.display()
        );
        return Ok(matches!(
            prompt(&mut reader, "[y/N]")?.to_ascii_lowercase().as_str(),
            "y" | "yes"
        ));
    }
    let verb = if options.action == Action::Repair {
        "Repair"
    } else {
        "Install"
    };
    loop {
        super::report_conflicts(&options.directory);
        eprintln!(
            "\n{verb} UAPKG in {}\nDefault CLI: {}\nPersistent PATH changes: {}",
            options.directory.display(),
            options.version.as_deref().unwrap_or(default),
            if options.skip_path { "skip" } else { "enable" }
        );
        let choice = prompt(
            &mut reader,
            &format!("1) {verb}   2) Customize   3) Cancel  [1]"),
        )?;
        match choice.to_ascii_lowercase().as_str() {
            "" | "1" | "install" | "repair" => return Ok(true),
            "3" | "cancel" | "q" => return Ok(false),
            "2" | "customize" => {
                let directory = prompt(&mut reader, "Installation directory (Enter to keep):")?;
                if !directory.is_empty() {
                    options.directory = directory.into();
                }
                let version = prompt(&mut reader, "Global CLI selector (Enter to keep):")?;
                if !version.is_empty() {
                    crate::catalog::selector(&version)?;
                    options.version = Some(version);
                }
                let path = prompt(&mut reader, "Configure PATH? (y/n, Enter to keep):")?;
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
                    _ => eprintln!("Expected y or n; keeping the previous setting."),
                }
            }
            _ => eprintln!("Enter 1, 2, or 3."),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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

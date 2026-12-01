use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

const BEGIN: &str = "# >>> uapkg installer >>>";
const END: &str = "# <<< uapkg installer <<<";

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
enum Shell {
    Bash,
    Zsh,
    Fish,
    Other,
}

impl Shell {
    fn detect() -> Self {
        match env::var_os("SHELL")
            .as_deref()
            .and_then(|p| Path::new(p).file_name())
            .and_then(|n| n.to_str())
        {
            Some("bash") => Self::Bash,
            Some("zsh") => Self::Zsh,
            Some("fish") => Self::Fish,
            _ => Self::Other,
        }
    }
    fn quote(self, dir: &str) -> String {
        let escaped = if matches!(self, Self::Fish) {
            dir.replace('\\', "\\\\").replace('\'', "\\'")
        } else {
            dir.replace('\'', "'\\''")
        };
        format!("'{escaped}'")
    }
    fn command(self, dir: &str) -> String {
        let arg = self.quote(dir);
        if matches!(self, Self::Fish) {
            format!("if not contains -- {arg} $PATH\n    set -gx PATH {arg} $PATH\nend")
        } else {
            format!(
                "case \":$PATH:\" in\n    *:{arg}:*) ;;\n    *) export PATH={arg}${{PATH:+\":$PATH\"}} ;;\nesac"
            )
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Profile {
    path: PathBuf,
    created: bool,
    leading_newline: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct PathPlan {
    directory: String,
    shell: Shell,
    profiles: Vec<Profile>,
}

impl PathPlan {
    pub(crate) fn activation(&self) -> String {
        if matches!(self.shell, Shell::Other) {
            return format!(
                "Add {} to PATH in your shell configuration.",
                self.directory
            );
        }
        format!(
            "Open a new terminal, or run this in the current shell:\n{}",
            self.shell.command(&self.directory)
        )
    }
    fn block(&self, profile: &Profile) -> String {
        let prefix = if profile.leading_newline { "\n" } else { "" };
        format!(
            "{prefix}{BEGIN}\n{}\n{END}\n",
            self.shell.command(&self.directory)
        )
    }
}

fn read(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("Cannot read shell profile {}", path.display())),
    }
}

fn persistent_dir(var: &str, fallback: PathBuf) -> PathBuf {
    env::var_os(var)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or(fallback)
}

pub(crate) fn plan(dir: &Path) -> Result<PathPlan> {
    let home = env::home_dir().context("Could not find your home directory")?;
    let shell = Shell::detect();
    let files = match shell {
        Shell::Fish => {
            vec![persistent_dir("XDG_CONFIG_HOME", home.join(".config")).join("fish/config.fish")]
        }
        Shell::Zsh => vec![persistent_dir("ZDOTDIR", home).join(".zshrc")],
        Shell::Bash => {
            let login = [".bash_profile", ".bash_login", ".profile"]
                .iter()
                .map(|f| home.join(f))
                .find(|p| p.exists())
                .unwrap_or_else(|| home.join(".profile"));
            vec![home.join(".bashrc"), login]
        }
        Shell::Other => Vec::new(),
    };
    // A temporary PATH in the calling shell says nothing about the next login.
    // The profile block itself checks for a pre-existing entry each time it runs.
    make_plan(dir, shell, files)
}

fn make_plan(dir: &Path, shell: Shell, paths: Vec<PathBuf>) -> Result<PathPlan> {
    let text = dir
        .to_str()
        .context("PATH setup requires a Unicode directory")?;
    ensure!(
        !text.contains([':', '\r', '\n']),
        "This directory cannot be represented in a shell PATH. Use --no-modify-path."
    );
    let mut profiles = Vec::<Profile>::new();
    for name in paths {
        // Keep a dotfile symlink intact. Reject a dangling link before making any changes.
        let path = match fs::symlink_metadata(&name) {
            Ok(_) => fs::canonicalize(&name)?,
            Err(e) if e.kind() == ErrorKind::NotFound => name,
            Err(e) => return Err(e.into()),
        };
        if profiles.iter().any(|p| p.path == path) {
            continue;
        }
        let current = read(&path)?;
        ensure!(
            !current.as_deref().is_some_and(marked),
            "{} already contains a UAPKG setup block. Repair the installation that owns it, or use --no-modify-path and configure this launcher explicitly.",
            path.display()
        );
        profiles.push(Profile {
            path,
            created: current.is_none(),
            leading_newline: current.is_some_and(|s| !s.is_empty() && !s.ends_with('\n')),
        });
    }
    Ok(PathPlan {
        directory: text.to_owned(),
        shell,
        profiles,
    })
}

fn marked(contents: &str) -> bool {
    contents.contains(BEGIN) || contents.contains(END)
}

fn select(plan: &PathPlan, present: bool) -> Result<PathPlan> {
    let mut selected = plan.clone();
    selected.profiles.clear();
    for profile in &plan.profiles {
        let contents = read(&profile.path)?.unwrap_or_default();
        let matches = contents.contains(&plan.block(profile));
        if (present && matches) || (!present && !marked(&contents)) {
            selected.profiles.push(profile.clone());
        } else if marked(&contents) && !matches {
            eprintln!(
                "uapkg: keeping the edited setup block in {}",
                profile.path.display()
            );
        }
    }
    Ok(selected)
}
pub(crate) fn pending(plan: &PathPlan) -> Result<PathPlan> {
    select(plan, false)
}
pub(crate) fn installed(plan: &PathPlan) -> Result<PathPlan> {
    select(plan, true)
}

fn write_profile(path: &Path, contents: &str) -> Result<()> {
    let parent = path.parent().context("Missing shell profile directory")?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    if let Ok(meta) = fs::metadata(path) {
        temp.as_file().set_permissions(meta.permissions())?;
    }
    temp.write_all(contents.as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

pub(crate) fn apply(plan: &PathPlan) -> Result<()> {
    for p in &plan.profiles {
        let current = read(&p.path)?.unwrap_or_default();
        if marked(&current) {
            continue;
        }
        let mut next = current;
        if !next.is_empty() && !next.ends_with('\n') && !p.leading_newline {
            next.push('\n');
        }
        next.push_str(&plan.block(p));
        write_profile(&p.path, &next)?;
    }
    Ok(())
}

pub(crate) fn remove(plan: &PathPlan) -> Result<()> {
    for p in &plan.profiles {
        let Some(current) = read(&p.path)? else {
            continue;
        };
        let block = plan.block(p);
        let Some(start) = current.find(&block) else {
            continue;
        };
        let (before, tail) = current.split_at(start);
        let after = &tail[block.len()..];
        let separator = if !before.is_empty()
            && !after.is_empty()
            && !before.ends_with('\n')
            && !after.starts_with('\n')
        {
            "\n"
        } else {
            ""
        };
        let next = format!("{before}{separator}{after}");
        if p.created && next.is_empty() {
            fs::remove_file(&p.path)?;
        } else {
            write_profile(&p.path, &next)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn shell_profiles_resolve_the_launcher_and_add_its_directory_only_once() -> Result<()> {
        use std::{os::unix::fs::PermissionsExt, process::Command};
        let home = tempfile::tempdir()?;
        let directory = home.path().join("quoted ' [bin]");
        fs::create_dir(&directory)?;
        let launcher = directory.join("uapkg");
        fs::write(&launcher, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700))?;
        for (shell, kind) in [
            ("bash", Shell::Bash),
            ("zsh", Shell::Zsh),
            ("fish", Shell::Fish),
        ] {
            if Command::new(shell).arg("--version").output().is_err() {
                continue;
            }
            let profile = home.path().join(format!("{shell}.rc"));
            let plan = make_plan(&directory, kind, vec![profile.clone()])?;
            apply(&plan)?;
            let check = if matches!(kind, Shell::Fish) {
                "source \"$PROFILE\"; source \"$PROFILE\"; command -s uapkg; string join : $PATH"
            } else {
                ". \"$PROFILE\"; . \"$PROFILE\"; command -v uapkg; printf '%s\\n' \"$PATH\""
            };
            let result = Command::new(shell)
                .args(["-c", check])
                .env("HOME", home.path())
                .env("PROFILE", &profile)
                .env("XDG_CONFIG_HOME", home.path())
                .env("ZDOTDIR", home.path())
                .output()?;
            assert!(
                result.status.success(),
                "{shell}: {}",
                String::from_utf8_lossy(&result.stderr)
            );
            let stdout = String::from_utf8(result.stdout)?;
            let mut lines = stdout.lines();
            assert_eq!(lines.next(), launcher.to_str(), "{shell}: {stdout}");
            assert_eq!(
                lines
                    .next()
                    .unwrap()
                    .split(':')
                    .filter(|entry| Path::new(entry) == directory)
                    .count(),
                1
            );
            remove(&plan)?;
            assert!(!profile.exists());
        }
        Ok(())
    }
    #[test]
    fn second_directory_cannot_claim_another_installations_profile() -> Result<()> {
        let home = tempfile::tempdir()?;
        let file = home.path().join(".zshrc");
        let p = make_plan(Path::new("/first"), Shell::Zsh, vec![file.clone()])?;
        apply(&p)?;
        let before = fs::read(&file)?;
        let message = make_plan(Path::new("/second"), Shell::Zsh, vec![file.clone()]).unwrap_err();
        assert!(message.to_string().contains("--no-modify-path"));
        assert_eq!(fs::read(file)?, before);
        Ok(())
    }
    #[test]
    fn restores_exact_original_and_preserves_edited_blocks() -> Result<()> {
        let home = tempfile::tempdir()?;
        let first = home.path().join(".profile");
        let second = home.path().join(".bashrc");
        fs::write(&first, "alias mine=yes")?;
        let p = make_plan(
            Path::new("/a b/o'ne"),
            Shell::Bash,
            vec![first.clone(), second.clone()],
        )?;
        apply(&pending(&p)?)?;
        apply(&p)?;
        assert_eq!(fs::read_to_string(&first)?.matches(BEGIN).count(), 1);
        let edited = fs::read_to_string(&second)?.replace("export PATH", "# edited\nexport PATH");
        fs::write(&second, &edited)?;
        remove(&installed(&p)?)?;
        assert_eq!(fs::read_to_string(first)?, "alias mine=yes");
        assert_eq!(fs::read_to_string(second)?, edited);
        Ok(())
    }
}

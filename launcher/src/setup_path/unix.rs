use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    env,
    ffi::OsStr,
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

const BEGIN: &str = "# >>> uapkg installer >>>";
const END: &str = "# <<< uapkg installer <<<";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
enum Shell {
    Bash,
    Zsh,
    Fish,
    Other,
}

impl Shell {
    fn detect() -> Self {
        match env::var_os("SHELL").as_deref().and_then(shell_name) {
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
    fn append_command(self, dir: &str) -> String {
        let arg = self.quote(dir);
        if matches!(self, Self::Fish) {
            format!(
                "contains -- {arg} $PATH; or contains -- {arg}/ $PATH; or set -gx PATH $PATH {arg}"
            )
        } else {
            format!(
                "case \":${{PATH-}}:\" in *:{arg}:*|*:{arg}/:*) ;; *) export PATH=${{PATH:+\"$PATH:\"}}{arg} ;; esac"
            )
        }
    }
    fn legacy_command(self, dir: &str) -> String {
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

fn shell_name(shell: &OsStr) -> Option<&str> {
    Path::new(shell).file_name()?.to_str()
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
enum ProfileEdit {
    // Journals written by 0.3.8 have no edit field and used the prepend block.
    #[default]
    Prepend,
    Append,
    ReplacePrepend,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Profile {
    path: PathBuf,
    created: bool,
    leading_newline: bool,
    #[serde(default)]
    edit: ProfileEdit,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct PathPlan {
    directory: String,
    shell: Shell,
    profiles: Vec<Profile>,
}

impl PathPlan {
    pub(crate) fn activation(&self) -> String {
        self.activation_in(Shell::detect(), env::var_os("PATH").as_deref())
    }

    fn activation_in(&self, shell: Shell, path: Option<&OsStr>) -> String {
        if path
            .is_some_and(|path| env::split_paths(path).any(|dir| dir == Path::new(&self.directory)))
        {
            return format!("{} is already on PATH in this terminal.", self.directory);
        }
        if shell == self.shell
            && self.profiles.iter().any(|profile| {
                read(&profile.path)
                    .ok()
                    .flatten()
                    .is_some_and(|text| self.installed_edit(profile, &text).is_some())
            })
        {
            return super::OPEN_NEW_TERMINAL.to_owned();
        }
        format!(
            "Append {} to PATH in your shell configuration.",
            self.directory
        )
    }

    fn installed_edit(&self, profile: &Profile, contents: &str) -> Option<ProfileEdit> {
        [ProfileEdit::Prepend, ProfileEdit::Append]
            .into_iter()
            .find(|&edit| contents.contains(&self.block(profile, edit)))
    }

    fn block(&self, profile: &Profile, edit: ProfileEdit) -> String {
        let prefix = if profile.leading_newline { "\n" } else { "" };
        let command = if edit == ProfileEdit::Prepend {
            self.shell.legacy_command(&self.directory)
        } else {
            self.shell.append_command(&self.directory)
        };
        format!("{prefix}{BEGIN}\n{command}\n{END}\n")
    }

    fn replace_block(
        &self,
        profile: &Profile,
        text: &str,
        from: ProfileEdit,
        to: ProfileEdit,
    ) -> Result<()> {
        let old = self.block(profile, from);
        if text.contains(&old) {
            write_profile(
                &profile.path,
                &text.replacen(&old, &self.block(profile, to), 1),
            )?;
        }
        Ok(())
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
            edit: ProfileEdit::Append,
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
        let edit = match plan.installed_edit(profile, &contents) {
            Some(edit) if present => edit,
            Some(ProfileEdit::Prepend) => ProfileEdit::ReplacePrepend,
            Some(_) => continue,
            None if marked(&contents) => {
                eprintln!(
                    "uapkg: keeping the edited setup block in {}",
                    profile.path.display()
                );
                continue;
            }
            None if present => continue,
            None => ProfileEdit::Append,
        };
        selected.profiles.push(Profile {
            edit,
            ..profile.clone()
        });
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
        if p.edit == ProfileEdit::ReplacePrepend {
            plan.replace_block(p, &current, ProfileEdit::Prepend, ProfileEdit::Append)?;
            continue;
        }
        if marked(&current) {
            continue;
        }
        let mut next = current;
        if !next.is_empty() && !next.ends_with('\n') && !p.leading_newline {
            next.push('\n');
        }
        next.push_str(&plan.block(p, p.edit));
        write_profile(&p.path, &next)?;
    }
    Ok(())
}

pub(crate) fn remove(plan: &PathPlan) -> Result<()> {
    for p in &plan.profiles {
        let Some(current) = read(&p.path)? else {
            continue;
        };
        if p.edit == ProfileEdit::ReplacePrepend {
            plan.replace_block(p, &current, ProfileEdit::Append, ProfileEdit::Prepend)?;
            continue;
        }
        let block = plan.block(p, p.edit);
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

    #[test]
    fn terminal_guidance_matches_the_current_path_and_installed_profile() -> Result<()> {
        let home = tempfile::tempdir()?;
        let directory = Path::new("/tools/bin");
        let profile = home.path().join(".bashrc");
        let plan = make_plan(directory, Shell::Bash, vec![profile.clone()])?;
        let manual = "Append /tools/bin to PATH in your shell configuration.";
        assert_eq!(plan.activation_in(Shell::Bash, None), manual);
        apply(&plan)?;
        assert_eq!(
            plan.activation_in(Shell::Bash, None),
            "Open a new terminal to start using UAPKG."
        );
        assert_eq!(plan.activation_in(Shell::Other, None), manual);
        let existing_path = env::join_paths(["/first", "/tools/bin/", "/last"])?;
        assert_eq!(
            plan.activation_in(Shell::Bash, Some(&existing_path)),
            "/tools/bin is already on PATH in this terminal."
        );
        fs::write(profile, format!("{BEGIN}\n# edited\n{END}\n"))?;
        assert_eq!(plan.activation_in(Shell::Bash, None), manual);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn profile_command_appends_once_and_preserves_existing_precedence() -> Result<()> {
        use std::{os::unix::fs::PermissionsExt, process::Command};
        let home = tempfile::tempdir()?;
        let directory = home.path().canonicalize()?.join(r"custom ' [$bin]\tools");
        fs::create_dir(&directory)?;
        let launcher = directory.join("uapkg");
        fs::write(&launcher, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700))?;
        let earlier = home.path().join("earlier");
        fs::create_dir(&earlier)?;
        let other_launcher = earlier.join("uapkg");
        fs::hard_link(&launcher, &other_launcher)?;
        let present = format!("{}:{}:/bin", earlier.display(), directory.display());
        let trailing_slash = format!("{}:{}/:/bin", earlier.display(), directory.display());
        let child = directory.join("child").display().to_string();
        for shell in ["sh", "dash", "bash", "zsh", "fish"] {
            if Command::new(shell).arg("--version").output().is_err() {
                continue;
            }
            let kind = if shell == "fish" {
                Shell::Fish
            } else {
                Shell::Bash
            };
            let command = kind.append_command(directory.to_str().unwrap());
            for (initial, expected_path, expected_launcher) in [
                (String::new(), directory.display().to_string(), &launcher),
                (
                    earlier.display().to_string(),
                    format!("{}:{}", earlier.display(), directory.display()),
                    &other_launcher,
                ),
                (present.clone(), present.clone(), &other_launcher),
                (
                    trailing_slash.clone(),
                    trailing_slash.clone(),
                    &other_launcher,
                ),
                (
                    child.clone(),
                    format!("{child}:{}", directory.display()),
                    &launcher,
                ),
            ] {
                let check = if shell == "fish" {
                    format!(
                        "set -gx PATH (string split -n : -- \"$INITIAL\"); {command}; {command}; command -s uapkg; printf '%s\\n' \"$PATH\""
                    )
                } else {
                    format!(
                        "export PATH=\"$INITIAL\"; {command}; {command}; command -v uapkg; printf '%s\\n' \"$PATH\""
                    )
                };
                let result = Command::new(shell)
                    .args(["-c", &check])
                    .env("INITIAL", initial)
                    .env("HOME", home.path())
                    .env("XDG_CONFIG_HOME", home.path())
                    .env("ZDOTDIR", home.path())
                    .output()?;
                assert!(
                    result.status.success(),
                    "{shell}: {}",
                    String::from_utf8_lossy(&result.stderr)
                );
                assert_eq!(
                    String::from_utf8(result.stdout)?,
                    format!("{}\n{expected_path}\n", expected_launcher.display()),
                    "{shell}"
                );
            }
        }
        Ok(())
    }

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
                "set -gx PATH /first /second; source \"$PROFILE\"; source \"$PROFILE\"; command -s uapkg; string join : $PATH"
            } else {
                "export PATH=/first:/second; . \"$PROFILE\"; . \"$PROFILE\"; command -v uapkg; printf '%s\\n' \"$PATH\""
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
                lines.next(),
                Some(format!("/first:/second:{}", directory.display()).as_str())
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
    fn repairs_and_rolls_back_only_exact_legacy_blocks() -> Result<()> {
        let home = tempfile::tempdir()?;
        let profile = home.path().join("profile");
        for (shell, command) in [
            (
                "Bash",
                "case \":$PATH:\" in\n    *:'/tools':*) ;;\n    *) export PATH='/tools'${PATH:+\":$PATH\"} ;;\nesac",
            ),
            (
                "Fish",
                "if not contains -- '/tools' $PATH\n    set -gx PATH '/tools' $PATH\nend",
            ),
        ] {
            let old: PathPlan = serde_json::from_value(serde_json::json!({
                "directory": "/tools", "shell": shell,
                "profiles": [{ "path": profile, "created": false, "leading_newline": true }]
            }))?;
            let original = "# user profile";
            let legacy = format!("{original}\n{BEGIN}\n{command}\n{END}\n");
            fs::write(&profile, &legacy)?;

            // A 0.3.8 journal can still undo either an install or an uninstall.
            remove(&old)?;
            assert_eq!(fs::read_to_string(&profile)?, original);
            apply(&old)?;
            assert_eq!(fs::read_to_string(&profile)?, legacy);
            assert_eq!(installed(&old)?.profiles[0].edit, ProfileEdit::Prepend);

            let with_trailing_line = format!("{legacy}# added later\n");
            fs::write(&profile, &with_trailing_line)?;
            let delta: PathPlan = serde_json::from_value(serde_json::to_value(pending(&old)?)?)?;
            assert_eq!(delta.profiles[0].edit, ProfileEdit::ReplacePrepend);
            remove(&delta)?;
            assert_eq!(fs::read_to_string(&profile)?, with_trailing_line);
            apply(&delta)?;
            let updated = fs::read_to_string(&profile)?;
            assert_eq!(
                updated,
                with_trailing_line.replace(command, &old.shell.append_command("/tools"))
            );
            assert!(pending(&old)?.profiles.is_empty());
            assert_eq!(installed(&old)?.profiles[0].edit, ProfileEdit::Append);
            remove(&delta)?;
            assert_eq!(fs::read_to_string(&profile)?, with_trailing_line);

            apply(&delta)?;
            remove(&installed(&old)?)?;
            assert_eq!(
                fs::read_to_string(&profile)?,
                format!("{original}\n# added later\n")
            );

            let edited = with_trailing_line.replace(command, "# customized");
            fs::write(&profile, &edited)?;
            assert!(pending(&old)?.profiles.is_empty());
            assert!(installed(&old)?.profiles.is_empty());
            apply(&delta)?;
            remove(&delta)?;
            assert_eq!(fs::read_to_string(&profile)?, edited);
        }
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

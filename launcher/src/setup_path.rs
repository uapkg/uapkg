#[cfg(any(unix, test))]
#[cfg_attr(not(unix), allow(dead_code))]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub(crate) use unix::{PathPlan, apply, installed, pending, plan, remove};
#[cfg(windows)]
pub(crate) use windows::{PathPlan, apply, installed, pending, plan, remove};

const OPEN_NEW_TERMINAL: &str = "Open a new terminal to start using UAPKG.";

use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

fn shadowing_command(target: &Path, path: &OsStr, cwd: &Path) -> Option<PathBuf> {
    let first = env::split_paths(path).find_map(|entry| {
        // Unix shells interpret an empty PATH element as the current directory.
        if cfg!(windows) && entry.as_os_str().is_empty() {
            return None;
        }
        let directory = cwd.join(entry);
        #[cfg(windows)]
        {
            // PowerShell checks for scripts even when .PS1 is absent from PATHEXT.
            let script = directory.join("uapkg.ps1");
            if script.is_file() {
                return Some(script);
            }
        }
        which::which(directory.join("uapkg")).ok()
    })?;
    (first.canonicalize().ok()? != target.canonicalize().ok()?).then_some(first)
}

pub(crate) fn warn_if_shadowed(target: &Path) {
    if let Some(path) = env::var_os("PATH")
        && !path.is_empty()
        && let Ok(cwd) = env::current_dir()
        && let Some(first) = shadowing_command(target, &path, &cwd)
    {
        let scope = if cfg!(windows)
            && first
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("ps1"))
        {
            "PowerShell finds"
        } else {
            "Your current PATH finds"
        };
        eprintln!(
            "uapkg: warning: {scope} {} first.\nTo use the launcher installed by setup, run {} by its full path.",
            first.display(),
            target.display()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn warns_only_when_another_command_wins_the_path_lookup() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let installed = temp.path().join("installed");
        let other = temp.path().join("other");
        fs::create_dir(&installed)?;
        fs::create_dir(&other)?;
        let target = installed.join(format!("uapkg{}", env::consts::EXE_SUFFIX));
        let wrapper = other.join(if cfg!(windows) { "uapkg.cmd" } else { "uapkg" });
        fs::write(&target, "")?;
        fs::write(&wrapper, "")?;
        let first = env::join_paths([&other, &installed])?;
        let last = env::join_paths([&installed, &other])?;
        let conflict = |path: &OsStr| shadowing_command(&target, path, temp.path());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o700))?;
            assert_eq!(conflict(&first), None); // A non-executable cannot shadow the launcher.
            fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700))?;
        }
        assert_eq!(conflict(&first).as_ref(), Some(&wrapper));
        assert_eq!(conflict(&last), None);
        fs::remove_file(&wrapper)?;
        #[cfg(windows)]
        {
            let script = other.join("uapkg.ps1");
            fs::write(&script, "")?;
            assert_eq!(conflict(&first), Some(script));
            assert_eq!(conflict(&last), None);
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, &wrapper)?;
            assert_eq!(conflict(&first), None);
        }
        Ok(())
    }
}

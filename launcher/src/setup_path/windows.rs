use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{env, path::Path};
use uapkg_windows_environment::{self as registry, UserPath};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct PathPlan {
    directory: String,
    owned: bool,
    value_was_absent: bool,
}

impl PathPlan {
    pub(crate) fn activation(&self) -> &'static str {
        let current_path = env::var_os("PATH").unwrap_or_default();
        activation(&self.directory, &current_path.to_string_lossy())
    }
}

fn activation(directory: &str, current_path: &str) -> &'static str {
    if path_contains(current_path, directory, false) {
        "The install directory is already on PATH."
    } else {
        super::OPEN_NEW_TERMINAL
    }
}

fn normalize(value: &str, expand: bool) -> String {
    let raw = value.trim().trim_matches('"');
    let mut expanded = String::new();
    let mut tail = raw;
    while let Some((before, after)) = tail.split_once('%').filter(|_| expand) {
        expanded.push_str(before);
        let Some((key, rest)) = after.split_once('%') else {
            expanded.push('%');
            tail = after;
            break;
        };
        if let Ok(value) = env::var(key) {
            expanded.push_str(&value);
        } else {
            expanded.push('%');
            expanded.push_str(key);
            expanded.push('%');
        }
        tail = rest;
    }
    expanded.push_str(tail);
    expanded
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

fn contains(value: &UserPath, dir: &str) -> bool {
    path_contains(&value.text, dir, value.expandable)
}

fn path_contains(path: &str, dir: &str, expand: bool) -> bool {
    let wanted = normalize(dir, false);
    path.split(';')
        .any(|entry| !entry.is_empty() && normalize(entry, expand) == wanted)
}

pub(crate) fn plan(dir: &Path) -> Result<PathPlan> {
    let input = dir
        .to_str()
        .context("PATH setup requires a Unicode directory")?;
    let directory = if let Some(share) = input.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{share}")
    } else {
        input.strip_prefix(r"\\?\").unwrap_or(input).to_owned()
    };
    ensure!(
        !directory.contains([';', '\r', '\n']) && directory.matches('%').count() < 2,
        "This directory cannot be represented in the user PATH. Use --no-modify-path."
    );
    let value = registry::read()?;
    let preexisting = value.as_ref().is_some_and(|v| contains(v, &directory))
        || registry::machine_path()?.is_some_and(|v| contains(&v, &directory));
    Ok(PathPlan {
        directory,
        owned: !preexisting,
        value_was_absent: value.is_none(),
    })
}

pub(crate) fn pending(plan: &PathPlan) -> Result<PathPlan> {
    let mut next = plan.clone();
    if plan.owned {
        next.owned = !registry::read()?.is_some_and(|v| contains(&v, &plan.directory))
            && !registry::machine_path()?.is_some_and(|v| contains(&v, &plan.directory));
    }
    Ok(next)
}
pub(crate) fn installed(plan: &PathPlan) -> Result<PathPlan> {
    let mut next = plan.clone();
    if plan.owned {
        next.owned =
            registry::read()?.is_some_and(|v| v.text.split(';').any(|e| e == plan.directory));
    }
    Ok(next)
}

pub(crate) fn apply(plan: &PathPlan) -> Result<()> {
    if !plan.owned {
        return Ok(());
    }
    let mut value = registry::read()?.unwrap_or(UserPath {
        text: String::new(),
        expandable: true,
    });
    if contains(&value, &plan.directory)
        || registry::machine_path()?.is_some_and(|v| contains(&v, &plan.directory))
    {
        return Ok(());
    }
    append_directory(&mut value.text, &plan.directory);
    registry::write(Some(&value))?;
    Ok(())
}

fn append_directory(path: &mut String, dir: &str) {
    if !path.is_empty() {
        path.push(';');
    }
    path.push_str(dir);
}

fn without_entry(value: &str, dir: &str) -> Option<String> {
    let mut entries: Vec<_> = value.split(';').collect();
    let index = entries.iter().position(|v| *v == dir)?;
    entries.remove(index);
    Some(entries.join(";"))
}

pub(crate) fn remove(plan: &PathPlan) -> Result<()> {
    if !plan.owned {
        return Ok(());
    }
    let Some(mut value) = registry::read()? else {
        return Ok(());
    };
    let Some(updated) = without_entry(&value.text, &plan.directory) else {
        return Ok(());
    };
    value.text = updated;
    if value.text.is_empty() && plan.value_was_absent {
        registry::write(None)?;
    } else {
        registry::write(Some(&value))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activation_matches_the_current_process_path_without_expanding_it() {
        assert_eq!(
            activation(r"C:\Local Tools", r#"C:\other;"c:/local tools/""#),
            "The install directory is already on PATH."
        );
        let system_root = env::var("SystemRoot").unwrap();
        for (dir, path) in [
            (system_root.as_str(), "%SystemRoot%"),
            (r"C:\Local Tools", ""),
            (r"C:\O'Brien $tools!", r"C:\unrelated"),
        ] {
            assert_eq!(
                activation(dir, path),
                "Open a new terminal to start using UAPKG."
            );
        }
    }

    #[test]
    fn preserves_raw_segments_and_removes_only_one_owned_entry() {
        for (original, expected) in [
            ("", r"C:\bin"),
            (r"C:\old", r"C:\old;C:\bin"),
            (r#"C:\old;;"%TOOLS%";"#, r#"C:\old;;"%TOOLS%";;C:\bin"#),
        ] {
            let mut updated = original.to_owned();
            append_directory(&mut updated, r"C:\bin");
            assert_eq!(updated, expected);
            assert_eq!(
                without_entry(&updated, r"C:\bin").as_deref(),
                Some(original)
            );
        }
        assert!(contains(
            &UserPath {
                text: r#";"C:\Test Path\";"#.to_owned(),
                expandable: false
            },
            "c:/test path"
        ));
        let mut raw = UserPath {
            text: "%SystemRoot%\\system32".into(),
            expandable: false,
        };
        let expanded = env::var("SystemRoot").unwrap() + "\\system32";
        assert!(!contains(&raw, &expanded));
        raw.expandable = true;
        assert!(contains(&raw, &expanded));
        assert_eq!(
            without_entry("C:\\bin;;%OTHER%;C:\\bin;", "C:\\bin").as_deref(),
            Some(";%OTHER%;C:\\bin;")
        );
    }
}

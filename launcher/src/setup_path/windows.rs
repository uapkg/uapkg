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
    pub(crate) fn activation(&self) -> String {
        let current_path = env::var_os("PATH").unwrap_or_default();
        activation(&self.directory, &current_path.to_string_lossy())
    }
}

fn activation(directory: &str, current_path: &str) -> String {
    if path_contains(current_path, directory, false) {
        return "The install directory is already on PATH.".to_owned();
    }

    let mut literal = String::new();
    for ch in directory.chars() {
        // PowerShell treats these typographic apostrophes as single-quote delimiters too.
        if matches!(ch, '\'' | '\u{2018}'..='\u{201b}') {
            literal.push(ch);
        }
        literal.push(ch);
    }
    let update = format!(
        "$dir = '{literal}'; $dirs = ($env:Path -split ';').Trim().Trim([char]34).Replace('/','\\').TrimEnd('\\'); if ($dir.TrimEnd('\\') -notin $dirs) {{ $env:Path = (([string]$env:Path, $dir) -ne '') -join ';' }}"
    );
    let mut text = format!(
        "To update PATH in an open terminal, run the command for your shell below. You can also open a new terminal from Start.\n\nPowerShell\n& {{ {update} }}"
    );
    if let Some(command) = cmd_activation(directory, current_path, &update) {
        text.push_str(&format!("\n\nCommand Prompt\n{command}"));
    }
    text
}

fn cmd_activation(directory: &str, current_path: &str, update: &str) -> Option<String> {
    let windows = env::var("SystemRoot").ok()?;
    if !windows
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ":\\_-.".contains(ch))
        || !directory.is_ascii()
        || directory.contains(['%', '!', '"', '\r', '\n'])
        || !current_path.is_ascii()
        || current_path.contains(['!', '\r', '\n'])
        || current_path.len() + directory.len() + 1 > 8180
    {
        return None;
    }
    // FOR substitutes %P as data after cmd parses shell operators. Expanding %PATH%
    // in the command itself would instead parse the receiving shell's PATH as code.
    // Protect the returned value from code-page loss, delayed ! expansion and cmd's
    // 8191-character limit, even when pasted into a different CMD than ran setup.
    let command = format!(
        r#"for /f "delims=" %P in ('{windows}\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "{update}; if ($env:Path -match '\A[ \x22-\x7e]{{1,8180}}\z') {{ 'PATH=' + $env:Path }} else {{ [Console]::Error.WriteLine('Open a new terminal from Start.') }}"') do @set "%P""#
    );
    (command.len() <= 8191).then_some(command)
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
    fn printed_commands_enable_uapkg_in_an_existing_shell() {
        use std::{
            fs,
            io::Write,
            process::{Command, Stdio},
        };

        let system = Path::new(&env::var_os("SystemRoot").unwrap()).join("System32");
        let cmd = system.join("cmd.exe");
        let powershell = system.join("WindowsPowerShell/v1.0/powershell.exe");
        let home = tempfile::tempdir().unwrap();
        let cmd_in_temp =
            activation(home.path().to_str().unwrap(), "").contains("\nCommand Prompt");
        for (folder, original, expect_cmd) in [
            (
                "custom & (tools)",
                r#"C:\session only;"C:\quoted & safe";C:\%literal%"#,
                true,
            ),
            ("clean shell", "", true),
            (
                "O'Brien ‘left’ ‚low‛ $tools! 5%",
                r#""C:\user & tools";C:\preserve!"#,
                false,
            ),
        ] {
            let bin = home.path().join(folder);
            fs::create_dir(&bin).unwrap();
            fs::copy(&cmd, bin.join("uapkg.exe")).unwrap();
            let directory = bin.to_str().unwrap();
            let mut expected = original.to_owned();
            append_directory(&mut expected, directory);
            let guidance = activation(directory, r"C:\installer");
            let assignment = guidance.lines().find(|s| s.starts_with("& {")).unwrap();
            let script = format!(
                "{assignment}\n{assignment}\nif ($env:Path -cne $env:EXPECTED_PATH) {{ exit 1 }}\nuapkg /d /c exit 37\nexit $LASTEXITCODE"
            );
            let result = Command::new(&powershell)
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .env("PATH", original)
                .env("EXPECTED_PATH", &expected)
                .current_dir(home.path())
                .output()
                .unwrap();
            assert_eq!(result.status.code(), Some(37), "{result:?}");

            let assignment = guidance.lines().find(|s| s.starts_with("for /f "));
            assert_eq!(assignment.is_some(), expect_cmd && cmd_in_temp);
            if let Some(assignment) = assignment {
                let mut child = Command::new(&cmd)
                    .args(["/d", "/q", "/v:on"])
                    .env("PATH", original)
                    .env("EXPECTED_PATH", &expected)
                    .env("UNSUPPORTED_PATH", r"C:\preserve!")
                    .current_dir(home.path())
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap();
                write!(
                    child.stdin.take().unwrap(),
                    "{assignment}\r\n{assignment}\r\n\
                     if not \"!PATH!\"==\"!EXPECTED_PATH!\" exit 1\r\n\
                     uapkg /d /c exit 37\r\n\
                     if not \"!errorlevel!\"==\"37\" exit 1\r\n\
                     set \"PATH=!UNSUPPORTED_PATH!\"\r\n\
                     {assignment}\r\n\
                     if not \"!PATH!\"==\"!UNSUPPORTED_PATH!\" exit 1\r\n\
                     exit 37\r\n"
                )
                .unwrap();
                let result = child.wait_with_output().unwrap();
                assert_eq!(result.status.code(), Some(37), "{result:?}");
                assert!(String::from_utf8_lossy(&result.stderr).contains("Open a new terminal"));
            }
        }
    }

    #[test]
    fn avoids_cmd_expansion_of_unsafe_existing_paths() {
        for path in [r"C:\café", r"C:\excited!", &"a".repeat(8191)] {
            assert!(!activation(r"C:\bin", path).contains("\nCommand Prompt"));
        }
    }

    #[test]
    fn activation_matches_the_current_process_path_without_expanding_it() {
        let dir = r"C:\Local Tools";
        let present = activation(dir, r#"C:\other;"c:/local tools/""#);
        assert!(!present.contains("$env:Path") && !present.contains("\nCommand Prompt"));
        let system_root = env::var("SystemRoot").unwrap();
        assert!(activation(&system_root, "%SystemRoot%").contains("$env:Path"));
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

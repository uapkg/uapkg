use std::{
    fmt,
    io::{self, Write},
    process::Command,
};

#[derive(Debug, PartialEq, Eq)]
pub enum Notice {
    Info(String),
    Warning(String),
    /// A one-time explanation of the selected CLI, subject to routine notice visibility.
    Selection(String),
}

pub(crate) fn emit_selection(notices: &mut Vec<Notice>, show: bool) {
    write_selection(notices, show, &mut io::stdout().lock());
}

fn write_selection(notices: &mut Vec<Notice>, show: bool, out: &mut impl Write) {
    notices.retain(|notice| {
        let Notice::Selection(message) = notice else {
            return true;
        };
        if show {
            let _ = writeln!(out, "uapkg: {message}");
            let _ = out.flush();
        }
        false
    });
}

pub(crate) fn warnings_only(notices: &mut Vec<Notice>) {
    notices.retain(|notice| matches!(notice, Notice::Warning(_)));
}

/// Optional progress must not prevent an install or a handoff if stdout is closed.
pub(crate) fn status(message: fmt::Arguments<'_>) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

pub(crate) fn emit(notices: &[Notice], separate: bool) {
    if !notices.is_empty() {
        write_to(
            notices,
            &mut io::stdout().lock(),
            &mut io::stderr().lock(),
            separate,
        );
    }
}

fn write_to(notices: &[Notice], out: &mut impl Write, err: &mut impl Write, separate: bool) {
    let mut has_info = false;
    let mut has_warning = false;
    for notice in notices {
        match notice {
            Notice::Info(message) | Notice::Selection(message) => {
                has_info = true;
                let _ = writeln!(out, "uapkg: {message}");
            }
            Notice::Warning(message) => {
                has_warning = true;
                let _ = writeln!(err, "uapkg: {message}");
            }
        }
    }
    if has_info {
        if separate {
            let _ = writeln!(out);
        }
        let _ = out.flush();
    }
    if has_warning {
        if separate {
            let _ = writeln!(err);
        }
        let _ = err.flush();
    }
}

pub(crate) fn apply(command: &mut Command, notices: &[Notice]) {
    let mut updates = Vec::new();
    let mut warnings = Vec::new();
    for notice in notices {
        match notice {
            Notice::Info(message) => updates.push(message),
            Notice::Warning(message) => warnings.push(message),
            Notice::Selection(_) => {}
        }
    }
    // Older CLIs print the original variable to stderr. Only warnings belong there.
    for (key, messages) in [
        ("UAPKG_LAUNCHER_UPDATE_NOTICES", updates),
        ("UAPKG_LAUNCHER_NOTICES", warnings),
    ] {
        command.env_remove(key);
        if !messages.is_empty() {
            let payload = serde_json::json!({"schemaVersion": 1, "messages": messages});
            command.env(key, payload.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_explanations_print_once_when_visible_and_are_consumed_when_quiet() {
        for (show, expected) in [(true, "uapkg: waiting for 1.9.5\n"), (false, "")] {
            let mut notices = vec![
                Notice::Info("available".into()),
                Notice::Selection("waiting for 1.9.5".into()),
                Notice::Warning("recovery".into()),
            ];
            let mut out = Vec::new();
            write_selection(&mut notices, show, &mut out);
            write_selection(&mut notices, true, &mut out);
            assert_eq!(out, expected.as_bytes());
            assert_eq!(
                notices,
                [
                    Notice::Info("available".into()),
                    Notice::Warning("recovery".into())
                ]
            );
        }
    }

    #[test]
    fn output_preserves_order_and_separates_only_streams_with_notices() {
        let notices = [
            Notice::Info("available".into()),
            Notice::Warning("recovery".into()),
            Notice::Selection("selected CLI 1.9.4".into()),
            Notice::Info("install instructions".into()),
        ];
        let mut out = Vec::new();
        let mut err = Vec::new();
        write_to(&notices, &mut out, &mut err, true);
        assert_eq!(
            out,
            b"uapkg: available\nuapkg: selected CLI 1.9.4\nuapkg: install instructions\n\n"
        );
        assert_eq!(err, b"uapkg: recovery\n\n");

        out.clear();
        err.clear();
        write_to(&notices[..1], &mut out, &mut err, false);
        assert_eq!(out, b"uapkg: available\n");
        assert!(err.is_empty());

        // The empty slice rejects every write. Warnings must still be delivered.
        write_to(&notices, &mut &mut [][..], &mut err, true);
        assert_eq!(err, b"uapkg: recovery\n\n");
    }

    #[test]
    fn only_warnings_reach_the_footer_variable_read_by_older_clis() {
        let mut command = Command::new("uapkg");
        let warnings = "UAPKG_LAUNCHER_NOTICES";
        let updates = "UAPKG_LAUNCHER_UPDATE_NOTICES";
        command.env(warnings, "stale").env(updates, "stale");
        let notices = [
            Notice::Info("available".into()),
            Notice::Warning("failed".into()),
            Notice::Info("install instructions".into()),
        ];
        apply(&mut command, &notices);
        let env: std::collections::BTreeMap<_, _> = command
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_str().unwrap(),
                    serde_json::from_str::<serde_json::Value>(value.unwrap().to_str().unwrap())
                        .unwrap(),
                )
            })
            .collect();
        assert_eq!(
            env[warnings],
            serde_json::json!({"schemaVersion":1,"messages":["failed"]})
        );
        assert_eq!(
            env[updates],
            serde_json::json!({"schemaVersion":1,"messages":["available","install instructions"]})
        );
        apply(&mut command, &notices[..1]);
        assert!(
            command
                .get_envs()
                .any(|(key, value)| key == warnings && value.is_none())
        );
        apply(&mut command, &[]);
        assert!(command.get_envs().all(|(_, value)| value.is_none()));
    }
}

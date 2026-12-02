use crate::routing::{Invocation, Scope};
use serde::Deserialize;
use std::{collections::HashSet, ffi::OsString, sync::LazyLock};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct UpdatePolicy {
    pub(crate) check: bool,
    pub(crate) show: bool,
}

impl UpdatePolicy {
    pub(crate) fn for_invocation(invocation: &Invocation, debug_info: bool) -> Self {
        let show = !debug_info && !invocation.offline && !RULES.exempts(&invocation.args);
        Self {
            check: show && invocation.scope() != Scope::Launcher,
            show,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rules {
    flags: Vec<String>,
    value_options: Vec<String>,
    commands: Vec<Vec<String>>,
    exact_commands: Vec<Vec<String>>,
    command_flags: Vec<CommandFlags>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommandFlags {
    command: Vec<String>,
    flags: Vec<String>,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../packages/uapkg/src/cli/update-policy.json"
    ))
    .expect("the bundled update policy must be valid")
});

impl Rules {
    fn exempts(&self, args: &[OsString]) -> bool {
        let mut words = Vec::new();
        let mut enabled = HashSet::new();
        let mut args = args.iter().take_while(|arg| *arg != "--").peekable();
        while let Some(arg) = args.next() {
            let arg = arg.to_str().unwrap_or("");
            if is_positional(arg) {
                words.push(arg);
                continue;
            }
            let (name, inline) = arg
                .split_once('=')
                .map_or((arg, None), |(n, v)| (n, Some(v)));
            let name = option_name(name);
            if self.value_options.contains(&name) {
                if inline.is_none() {
                    args.next_if(|arg| is_positional(arg.to_str().unwrap_or("")));
                }
                continue;
            }
            if let Some(name) = name.strip_prefix("--no-") {
                if inline.is_none() {
                    enabled.remove(&format!("--{name}"));
                }
                continue;
            }
            let value = inline.or_else(|| {
                args.next_if(|arg| *arg == "true" || *arg == "false")
                    .and_then(|arg| arg.to_str())
            });
            if value.is_none_or(|value| value == "true") {
                enabled.insert(name);
            } else {
                enabled.remove(&name);
            }
        }
        let has_flag = |flags: &[String]| flags.iter().any(|flag| enabled.contains(flag));
        let starts_with = |command: &[String]| {
            words.len() >= command.len()
                && words.iter().zip(command).all(|(word, name)| *word == name)
        };
        has_flag(&self.flags)
            || self.commands.iter().any(|command| starts_with(command))
            || self
                .exact_commands
                .iter()
                .any(|command| words.len() == command.len() && starts_with(command))
            || self
                .command_flags
                .iter()
                .any(|rule| starts_with(&rule.command) && has_flag(&rule.flags))
    }
}

fn is_positional(arg: &str) -> bool {
    let Some(number) = arg.strip_prefix('-') else {
        return true;
    };
    // yargs accepts '-' and negative decimal numbers as option arguments.
    let digits = |s: &str| s.bytes().all(|c| c.is_ascii_digit());
    match number.split_once('.') {
        Some((integer, fraction)) => digits(integer) && !fraction.is_empty() && digits(fraction),
        None => digits(number),
    }
}

// yargs accepts camelCase spellings for long dashed options.
fn option_name(name: &str) -> String {
    let mut result = String::new();
    for ch in name.chars() {
        if name.starts_with("--") && ch.is_ascii_uppercase() {
            result.push('-');
            result.push(ch.to_ascii_lowercase());
        } else {
            result.push(ch);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_launcher_diagnostic_always_skips_optional_updates_and_output() {
        let invocation = Invocation::parse(
            ["install", "--debug-info", "false"]
                .map(OsString::from)
                .to_vec(),
        )
        .unwrap();
        let diagnostics = crate::diagnostics::requested(&invocation.args);
        assert!(diagnostics);
        let policy = UpdatePolicy::for_invocation(&invocation, diagnostics);
        assert!(!policy.check && !policy.show);
    }

    #[test]
    fn offline_execution_never_prints_optional_progress_or_notices() {
        let mut invocation = Invocation::parse(vec!["install".into()]).unwrap();
        // --offline and UAPKG_OFFLINE=1 produce the same routed state.
        invocation.offline = true;
        let policy = UpdatePolicy::for_invocation(&invocation, false);
        assert!(!policy.check && !policy.show);
    }

    #[test]
    fn shared_command_policy_matches_the_cli() {
        #[derive(Deserialize)]
        struct Case {
            args: Vec<String>,
            exempt: bool,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../packages/uapkg/tests/cli/update-policy-cases.json"
        ))
        .unwrap();
        for case in cases {
            let args: Vec<_> = case.args.iter().map(OsString::from).collect();
            assert_eq!(RULES.exempts(&args), case.exempt, "{args:?}");
        }
    }

    #[test]
    fn ordinary_commands_both_check_and_report_but_explicit_commands_handle_their_own_check() {
        for (args, check, show) in [
            (vec!["install"], true, true),
            (vec!["install", "--frozen"], false, false),
            (vec!["launcher-update"], false, true),
        ] {
            let mut invocation =
                Invocation::parse(args.iter().map(OsString::from).collect()).unwrap();
            invocation.offline = false;
            assert_eq!(
                UpdatePolicy::for_invocation(&invocation, false),
                UpdatePolicy { check, show },
                "{args:?}"
            );
        }
    }
}

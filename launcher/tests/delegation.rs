mod support;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};
use uapkg_launcher::model::platform;

fn node_path() -> PathBuf {
    if let Some(path) = std::env::var_os("UAPKG_TEST_NODE") {
        return path.into();
    }
    let output = Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .expect("Run these tests through vp run launcher:test or set UAPKG_TEST_NODE");
    assert!(output.status.success());
    String::from_utf8(output.stdout).unwrap().trim().into()
}

fn write(path: &Path, value: Value) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, value.to_string()).unwrap();
}

fn link_node(directory: &Path) -> PathBuf {
    fs::create_dir_all(directory).unwrap();
    let destination = directory.join(if cfg!(windows) { "node.exe" } else { "node" });
    let node = node_path();
    if fs::hard_link(&node, &destination).is_err() {
        fs::copy(&node, &destination).unwrap();
    }
    destination
}

fn fixture_engine(home: &Path, _source: &str, version: &str) {
    let root = home.join("engines").join(version).join(platform().unwrap());
    fs::create_dir_all(&root).unwrap();
    let executable = link_node(&root)
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    fs::write(root.join("fixture.cjs"), r#"
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.UAPKG_TEST_CONFIG_WRITER === '1' && args[0] === 'config' && args[1] === 'set' && args[2] === 'launcher.defaultCliVersion' && args[4] === '--global') {
  const profile = path.join(process.env.USERPROFILE || process.env.HOME, '.uapkg');
  const file = path.join(profile, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.launcher = {...config.launcher, defaultCliVersion: args[3]};
  fs.writeFileSync(file, JSON.stringify(config));
}
process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),version:process.env.UAPKG_CLI_VERSION,sentinel:process.env.UAPKG_TEST_SENTINEL,offline:process.env.UAPKG_OFFLINE,retryFlags:JSON.parse(process.env.UAPKG_INTERNAL_RETRY_FLAGS || 'null'),input:fs.readFileSync(0,'utf8'),debugContext:process.env.UAPKG_LAUNCHER_CONTEXT ? JSON.parse(process.env.UAPKG_LAUNCHER_CONTEXT) : null}));
process.stderr.write('fixture-stderr');
process.exit(Number(process.env.UAPKG_TEST_EXIT || '0'));
"#).unwrap();
    write(
        &root.join("engine.json"),
        json!({"schemaVersion":1,"version":version,"platform":platform().unwrap(),"kind":"node","executable":executable,"args":["fixture.cjs"]}),
    );
    write(
        &root.join(".installed.json"),
        json!({"schemaVersion":1,"version":version,"platform":platform().unwrap()}),
    );
}

fn check_directories(home: &Path, executable: &Path) -> [PathBuf; 2] {
    let executable = executable.canonicalize().unwrap();
    let identity: String = Sha256::digest(executable.as_os_str().as_encoded_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    [
        home.join("catalog/cli/checks"),
        home.join("catalog/launcher/checks").join(identity),
    ]
}

fn seed_daily_checks(home: &Path, executable: &Path, filename: &str) {
    // The fixture can cover a recent moderation check independently of an update.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    for directory in check_directories(home, executable) {
        write(&directory.join(filename), json!({"lastAttempt":now}));
    }
}

fn run(home: &Path, cwd: &Path, args: &[&str]) -> Output {
    if !args.contains(&"--offline") {
        seed_daily_checks(home, Path::new(env!("CARGO_BIN_EXE_uapkg")), "check.json");
    }
    support::output(
        Command::new(env!("CARGO_BIN_EXE_uapkg"))
            .args(args)
            .current_dir(cwd)
            .env("HOME", home.parent().unwrap())
            .env("USERPROFILE", home.parent().unwrap())
            .env("UAPKG_TEST_SENTINEL", "unchanged")
            .env("UAPKG_INTERNAL_RETRY_FLAGS", "stale-parent-retry-flags")
            .env(
                "UAPKG_LAUNCHER_CONTEXT",
                "stale-parent-context-must-not-survive",
            )
            .env_remove("UAPKG_OFFLINE")
            .env("PATH", ""),
    )
    .unwrap()
}

fn selected(output: Output, expected: &str) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stderr),
        if cfg!(feature = "development") {
            "DEVELOPMENT BUILD [LAUNCHER]\nfixture-stderr"
        } else {
            "fixture-stderr"
        }
    );
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["version"], expected);
    body
}

#[test]
fn piped_commands_check_for_updates_unless_the_command_is_exempt() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    fixture_engine(&home, "", "1.2.3");
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.3"}}),
    );
    let executable = Path::new(env!("CARGO_BIN_EXE_uapkg"));
    seed_daily_checks(&home, executable, "policy.json");
    let run = |args: &[&str], ci: &str| {
        support::output(
            Command::new(executable)
                .args(args)
                .current_dir(dir.path())
                .env("HOME", dir.path())
                .env("USERPROFILE", dir.path())
                .env("CI", ci)
                .env_remove("UAPKG_OFFLINE"),
        )
        .unwrap()
    };
    for (ci, args) in [
        ("false", vec!["--version"]),
        ("false", vec!["list", "--json"]),
        ("true", vec!["install", "--frozen"]),
        ("false", vec!["whoami", "username"]),
    ] {
        assert_eq!(selected(run(&args, ci), "1.2.3")["args"], json!(args));
        for directory in check_directories(&home, executable) {
            assert!(
                !directory.join("check.json").exists(),
                "{args:?} claimed an update check in {directory:?}"
            );
        }
    }
    // The clock is recorded before fetching. A directory in its place proves
    // the child attempted the due check without making any network requests.
    for directory in check_directories(&home, executable) {
        seed_daily_checks(&home, executable, "check.json");
        let clock = directory.join("check.json");
        fs::remove_file(&clock).unwrap();
        fs::create_dir(&clock).unwrap();
        for ci in ["false", "true"] {
            let output = run(&["install"], ci);
            assert!(!output.status.success());
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                stderr.contains(&format!("Could not save {}.", clock.display())),
                "{stderr}"
            );
        }
        fs::remove_dir(&clock).unwrap();
    }
}

fn fixture_cache(home: &Path, version: &str, target: &str) {
    let root = home.join("engines").join(version).join(target);
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("engine"), b"listing fixture").unwrap();
    write(
        &root.join("engine.json"),
        json!({"schemaVersion":1,"version":version,"platform":target,"kind":"sea","executable":"engine","args":[]}),
    );
    write(
        &root.join(".installed.json"),
        json!({"schemaVersion":1,"version":version,"platform":target}),
    );
}

fn listed(output: Output) -> String {
    assert!(output.status.success(), "{output:?}");
    assert_eq!(
        String::from_utf8_lossy(&output.stderr),
        if cfg!(feature = "development") {
            "DEVELOPMENT BUILD [LAUNCHER]\n"
        } else {
            ""
        },
        "{output:?}"
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn local_list_orders_all_selections_before_valid_current_platform_installations() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    let target = platform().unwrap();
    for version in ["1.7.0", "1.6.0", "1.10.0", "1.7.1", "1.6.1"] {
        fixture_cache(&home, version, target);
    }
    fixture_cache(&home, "9.0.0", target);
    fs::remove_file(home.join("engines/9.0.0").join(target).join("engine")).unwrap();
    let foreign = if target == "darwin-x64" {
        "win-x64"
    } else {
        "darwin-x64"
    };
    fixture_cache(&home, "10.0.0", foreign);
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.7.0"},"registry":"preserve"}),
    );
    write(
        &dir.path().join("uapkg.json"),
        json!({"kind":"project","uapkgVersion":"1.7.2"}),
    );
    let configuration = fs::read(home.join("config.json")).unwrap();
    let manifest = fs::read(dir.path().join("uapkg.json")).unwrap();
    let output = listed(run(
        &home,
        dir.path(),
        &["version", "list", "--cli-version=1.6.0"],
    ));
    assert_eq!(
        output,
        concat!(
            "1.7.0 (global default, installed)\n",
            "1.7.2 (project pin, not installed)\n",
            "1.6.0 (cli override, installed)\n",
            "\n1.10.0\n1.7.1\n1.6.1\n",
            "\nTo see the list of available versions, run `uapkg version list available`.\n"
        )
    );
    assert_eq!(fs::read(home.join("config.json")).unwrap(), configuration);
    assert_eq!(fs::read(dir.path().join("uapkg.json")).unwrap(), manifest);
    for name in ["staging", "locks", "maintenance"] {
        assert!(!home.join(name).exists(), "Listing created {name}");
    }
    assert!(!home.join("engines/1.7.2").exists());
}

#[test]
fn local_list_merges_roles_and_names_only_the_roles_using_an_alias() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    fixture_cache(&home, "1.7.2", platform().unwrap());
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"latest"}}),
    );
    write(
        &dir.path().join("uapkg.json"),
        json!({"kind":"project","uapkgVersion":"1.7.2"}),
    );
    write(
        &home.join("catalog/cli/resolutions.json"),
        json!({"active":{"latest":"1.7.2"}}),
    );
    let resolutions = fs::read(home.join("catalog/cli/resolutions.json")).unwrap();
    let output = listed(run(
        &home,
        dir.path(),
        &["version", "list", "--cli-version=1.7.2"],
    ));
    assert_eq!(
        output,
        concat!(
            "1.7.2 (global default, project pin, cli override, installed) (global default uses alias `latest`)\n",
            "\nTo see the list of available versions, run `uapkg version list available`.\n"
        )
    );
    assert_eq!(
        fs::read(home.join("catalog/cli/resolutions.json")).unwrap(),
        resolutions
    );
    assert_eq!(fs::read_dir(home.join("catalog/cli")).unwrap().count(), 2);
    assert!(!home.join("staging").exists());
}

#[test]
fn local_list_includes_generated_defaults_and_keeps_uncached_aliases_visible() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    let footer = "\nTo see the list of available versions, run `uapkg version list available`.\n";
    assert_eq!(
        listed(run(&home, dir.path(), &["version", "list"])),
        format!("latest (global default, unresolved)\n{footer}")
    );
    assert!(!home.join("config.json").exists());
    fixture_cache(&home, "1.7.0", platform().unwrap());
    assert_eq!(
        listed(run(&home, dir.path(), &["version", "list"])),
        format!("latest (global default, unresolved)\n\n1.7.0\n{footer}")
    );
    write(&dir.path().join("uapkg.json"), json!({"kind":"project"}));
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"latest"}}),
    );
    assert_eq!(
        listed(run(&home, dir.path(), &["version", "list"])),
        format!("latest (global default, unresolved)\n\n1.7.0\n{footer}")
    );
    assert!(!home.join("catalog/cli/index.json.verified.json").exists());
}

#[test]
fn layered_defaults_select_the_cli_without_changing_global_management_or_delegation() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    let project = dir.path().join("game");
    let cwd = project.join("src");
    write(&project.join("uapkg.json"), json!({"kind":"project"}));
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.3"}}),
    );
    write(
        &project.join(".uapkg/config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.4","autoLauncherUpdate":false}}),
    );
    write(
        &cwd.join(".uapkg/config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.5","autoCLIUpdate":false}}),
    );
    fixture_engine(&home, "", "1.2.5");
    fixture_engine(&home, "", "1.2.3");
    let config = fs::read(cwd.join(".uapkg/config.json")).unwrap();
    for command in ["install", "whoami"] {
        selected(run(&home, &cwd, &[command, "--offline"]), "1.2.5");
    }
    let body = selected(
        run(
            &home,
            &cwd,
            &["config", "get", "launcher.defaultCliVersion", "--offline"],
        ),
        "1.2.5",
    );
    assert_eq!(
        body["args"],
        json!(["config", "get", "launcher.defaultCliVersion"])
    );
    let diagnostic = selected(run(&home, &cwd, &["--debug-info", "--offline"]), "1.2.5");
    assert_eq!(diagnostic["debugContext"]["globalCliVersion"], "1.2.3");
    assert_eq!(diagnostic["debugContext"]["configCliVersion"], "1.2.5");
    assert_eq!(diagnostic["debugContext"]["configSource"], "local");
    let global_diagnostic = selected(
        run(
            &home,
            &cwd,
            &["version", "default", "--debug-info", "--offline"],
        ),
        "1.2.3",
    );
    assert_eq!(global_diagnostic["debugContext"]["configSource"], "global");
    assert_eq!(
        String::from_utf8(run(&home, &cwd, &["version", "default"]).stdout).unwrap(),
        "1.2.3\n"
    );
    assert_eq!(
        String::from_utf8(run(&home, &cwd, &["version", "current", "--offline"]).stdout).unwrap(),
        "1.2.5\n"
    );
    let listing = listed(run(&home, &cwd, &["version", "list"]));
    assert!(listing.contains("1.2.3 (global default, installed)"));
    assert!(listing.contains("1.2.5 (config default, installed)"));
    assert_eq!(fs::read(cwd.join(".uapkg/config.json")).unwrap(), config);
}

#[test]
fn invalid_local_default_warns_and_config_commands_still_delegate() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    let cwd = dir.path().join("game");
    write(&cwd.join("uapkg.json"), json!({"kind":"project"}));
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.3"}}),
    );
    let local = cwd.join(".uapkg/config.json");
    write(
        &local,
        json!({"launcher":{"defaultCliVersion":{"private":"never print this object"},"autoCLIUpdate":false}}),
    );
    fixture_engine(&home, "", "1.2.3");
    let original = fs::read(&local).unwrap();
    let output = run(
        &home,
        &cwd,
        &["config", "get", "launcher.defaultCliVersion", "--offline"],
    );
    assert!(output.status.success(), "{output:?}");
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["version"], "1.2.3");
    assert_eq!(
        body["args"],
        json!(["config", "get", "launcher.defaultCliVersion"])
    );
    let warning = String::from_utf8(output.stderr).unwrap();
    assert_eq!(warning.matches("uapkg: warning:").count(), 1);
    assert!(warning.contains("launcher.defaultCliVersion"));
    assert!(warning.contains("local config"));
    assert!(warning.contains("expected"));
    assert!(warning.contains("object"));
    assert!(warning.contains("1.2.3"));
    assert!(warning.contains("global config"));
    assert!(!warning.contains("never print this object"));
    assert_eq!(fs::read(&local).unwrap(), original);
}

#[test]
fn two_project_pins_global_commands_unknown_commands_and_override_delegate_correctly() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    fixture_engine(&home, "github-releases", "1.2.3");
    fixture_engine(&home, "github-releases", "2.0.0");
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.3"},"registry":"team"}),
    );
    let a = dir.path().join("Project A");
    let b = dir.path().join("Project B");
    write(
        &a.join("uapkg.json"),
        json!({"kind":"project","uapkgVersion":"1.2.3"}),
    );
    write(
        &b.join("uapkg.json"),
        json!({"kind":"project","uapkgVersion":"2.0.0"}),
    );
    write(
        &b.join(".uapkg/config.json"),
        json!({"launcher":{"defaultCliVersion":"99.0.0"}}),
    );
    let sync = selected(run(&home, &b, &["sync", "--json"]), "2.0.0");
    assert_eq!(sync["offline"], "1");
    assert_eq!(sync["args"], json!(["sync", "--json"]));
    let plain = selected(run(&home, &a, &["install"]), "1.2.3");
    assert!(plain["retryFlags"].is_null());
    let offline = selected(run(&home, &a, &["--offline", "install"]), "1.2.3");
    assert_eq!(offline["retryFlags"], json!([[0, ["--offline"]]]));
    let retry = selected(
        run(
            &home,
            &a,
            &[
                "--offline",
                "add",
                "mesh",
                "--min-release-age=1d",
                "--cli-version=2.0.0",
                "--json",
                "--",
                "--offline",
                "literal",
            ],
        ),
        "2.0.0",
    );
    assert_eq!(
        retry["args"],
        json!([
            "add",
            "mesh",
            "--min-release-age=1d",
            "--json",
            "--",
            "--offline",
            "literal"
        ])
    );
    assert_eq!(
        retry["retryFlags"],
        json!([[0, ["--offline"]], [3, ["--cli-version=2.0.0"]]])
    );
    let retry = selected(
        run(
            &home,
            &a,
            &[
                "install",
                "--cli-version",
                "2.0.0",
                "--offline",
                "--registry",
                "--offline",
            ],
        ),
        "2.0.0",
    );
    assert_eq!(
        retry["retryFlags"],
        json!([[1, ["--cli-version", "2.0.0"]], [1, ["--offline"]]])
    );
    let body = selected(
        run(
            &home,
            &b,
            &[
                "--offline",
                "future-command",
                "a b",
                "--offline",
                "--",
                "--offline",
                "--cli-version",
                "literal-value",
                "\"quoted\"",
                "",
            ],
        ),
        "2.0.0",
    );
    assert_eq!(
        body["args"],
        json!([
            "future-command",
            "a b",
            "--",
            "--offline",
            "--cli-version",
            "literal-value",
            "\"quoted\"",
            ""
        ])
    );
    assert_eq!(body["sentinel"], "unchanged");
    assert_eq!(body["offline"], "1");
    assert!(body["debugContext"].is_null());
    assert!(body["retryFlags"].is_null());
    assert_eq!(
        Path::new(body["cwd"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        b.canonicalize().unwrap()
    );
    fixture_engine(&home, "github-releases", "99.0.0");
    selected(run(&home, &b, &["--offline", "whoami"]), "99.0.0");
    selected(
        run(
            &home,
            &a,
            &["--offline", "--cli-version", "2.0.0", "whoami"],
        ),
        "2.0.0",
    );
    selected(run(&home, &b, &["--offline", "--version"]), "2.0.0");
    for args in [
        vec!["--version", "--cli-version", "2.0.0", "--offline"],
        vec!["--cli-version=2.0.0", "--version", "--offline"],
        vec!["--offline", "--version", "--cli-version=2.0.0"],
    ] {
        let body = selected(run(&home, &a, &args), "2.0.0");
        assert_eq!(body["args"], json!(["--version"]));
    }
    for command in ["login", "logout", "whoami"] {
        let body = selected(
            run(&home, &a, &[command, "--cli-version", "2.0.0", "--offline"]),
            "2.0.0",
        );
        assert_eq!(body["args"], json!([command]));
    }
    let body = selected(
        run(
            &home,
            &a,
            &[
                "future-command",
                "payload",
                "--cli-version=2.0.0",
                "--offline",
            ],
        ),
        "2.0.0",
    );
    assert_eq!(body["args"], json!(["future-command", "payload"]));
    let body = selected(
        run(
            &home,
            &a,
            &[
                "future-command",
                "--registry",
                "--cli-version=9.0.0",
                "--config",
                "--offline",
                "--cli-version=2.0.0",
                "--offline",
            ],
        ),
        "2.0.0",
    );
    assert_eq!(
        body["args"],
        json!([
            "future-command",
            "--registry",
            "--cli-version=9.0.0",
            "--config",
            "--offline"
        ])
    );
    let current = run(&home, &a, &["--cli-version", "2.0.0", "version", "current"]);
    assert!(current.status.success());
    assert_eq!(String::from_utf8_lossy(&current.stdout).trim(), "2.0.0");
    let current = run(
        &home,
        &a,
        &["version", "current", "--cli-version=2.0.0", "--offline"],
    );
    assert!(current.status.success());
    assert_eq!(String::from_utf8_lossy(&current.stdout).trim(), "2.0.0");
    let failure = support::output(
        Command::new(env!("CARGO_BIN_EXE_uapkg"))
            .args(["--offline", "install"])
            .current_dir(&b)
            .env("HOME", dir.path())
            .env("USERPROFILE", dir.path())
            .env("UAPKG_TEST_EXIT", "37"),
    )
    .unwrap();
    assert_eq!(failure.status.code(), Some(37));
}

#[test]
fn diagnostics_report_launcher_location_without_raw_arguments_or_configuration() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    fixture_engine(&home, "github-releases", "1.2.3");
    fixture_engine(&home, "github-releases", "2.0.0");
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.3"},"unrelatedSecret":"config-secret-token"}),
    );
    let project = dir.path().join("private-project-name");
    write(
        &project.join("uapkg.json"),
        json!({"kind":"project","uapkgVersion":"2.0.0","unrelatedSecret":"manifest-secret-token"}),
    );
    let pinned = selected(
        run(
            &home,
            &project,
            &[
                "install",
                "--debug-info",
                "raw-argument-secret-token",
                "--offline",
            ],
        ),
        "2.0.0",
    );
    let context = &pinned["debugContext"];
    let launcher_path = context["launcherPath"].as_str().unwrap();
    assert!(Path::new(launcher_path).is_absolute());
    assert_eq!(
        Path::new(launcher_path).canonicalize().unwrap(),
        Path::new(env!("CARGO_BIN_EXE_uapkg"))
            .canonicalize()
            .unwrap()
    );
    assert_eq!(
        context,
        &json!({"schemaVersion":1,"launcherVersion":env!("CARGO_PKG_VERSION"),"launcherPath":launcher_path,"installMethod":"standalone","globalSettingsState":"available","globalCliVersion":"1.2.3","configCliVersion":"1.2.3","configSource":"global","projectCliVersion":"2.0.0","projectState":"pinned","overrideCliVersion":null,"selectedCliVersion":"2.0.0","selectionReason":"project-pin","engineKind":"node","offline":true})
    );
    let serialized = context.to_string();
    for forbidden in [
        "private-project-name",
        "config-secret-token",
        "manifest-secret-token",
        "raw-argument-secret-token",
        "stale-parent-context",
    ] {
        assert!(!serialized.contains(forbidden));
    }
    assert!(!serialized.contains(&dir.path().to_string_lossy().to_string()));

    let overridden = selected(
        run(
            &home,
            &project,
            &["install", "--cli-version", "1.2.3", "--debug-info=true"],
        ),
        "1.2.3",
    );
    assert_eq!(overridden["debugContext"]["selectionReason"], "override");
    assert_eq!(overridden["debugContext"]["overrideCliVersion"], "1.2.3");
    assert_eq!(overridden["debugContext"]["projectCliVersion"], "2.0.0");
    assert_eq!(overridden["debugContext"]["offline"], false);
    let global = selected(run(&home, &project, &["whoami", "--debug-info"]), "1.2.3");
    assert_eq!(global["debugContext"]["selectionReason"], "global-command");
    assert_eq!(global["debugContext"]["projectCliVersion"], "2.0.0");
    let no_project = selected(run(&home, dir.path(), &["--debug-info"]), "1.2.3");
    assert_eq!(
        no_project["debugContext"]["selectionReason"],
        "global-default"
    );
    assert_eq!(no_project["debugContext"]["projectState"], "none");
    let unpinned = project.join("nested");
    write(&unpinned.join("uapkg.json"), json!({"kind":"project"}));
    let unpinned = selected(run(&home, &unpinned, &["--debug-info"]), "1.2.3");
    assert_eq!(unpinned["debugContext"]["projectState"], "unpinned");
    assert!(unpinned["debugContext"]["projectCliVersion"].is_null());

    fs::write(
        project.join("uapkg.json"),
        "malformed-secret-manifest-content",
    )
    .unwrap();
    for args in [
        vec!["whoami", "--debug-info"],
        vec!["install", "--cli-version=1.2.3", "--debug-info"],
    ] {
        let result = selected(run(&home, &project, &args), "1.2.3");
        assert_eq!(result["debugContext"]["projectState"], "unavailable");
        assert!(result["debugContext"]["projectCliVersion"].is_null());
        assert!(
            !result["debugContext"]
                .to_string()
                .contains("malformed-secret")
        );
    }
    for args in [
        vec!["install"],
        vec!["install", "--debug-info=false"],
        vec!["install", "--debug-info", "--no-debug-info"],
        vec!["install", "--debug-info", "--debug-info=false"],
        vec!["install", "--", "--debug-info"],
        vec!["install", "--registry", "--debug-info"],
        vec!["--version", "--debug-info"],
    ] {
        let mut args = args;
        args.insert(0, "--offline");
        let result = selected(run(&home, dir.path(), &args), "1.2.3");
        assert!(result["debugContext"].is_null(), "{args:?}");
    }
    let missing = run(
        &home,
        dir.path(),
        &["--debug-info", "--cli-version=999.0.0", "--offline"],
    );
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("not cached"));
    assert!(!home.join("staging").exists());
    let configuration_before = fs::read(home.join("config.json")).unwrap();
    for args in [
        vec!["launcher-update", "--debug-info"],
        vec!["version", "install", "999.0.0", "--debug-info"],
        vec!["launcher", "--debug-info"],
    ] {
        let body = selected(run(&home, &project, &args), "1.2.3");
        assert_eq!(body["args"], json!(args));
        assert_eq!(body["debugContext"]["selectionReason"], "global-command");
        assert_eq!(body["debugContext"]["projectState"], "unavailable");
    }
    assert_eq!(
        fs::read(home.join("config.json")).unwrap(),
        configuration_before
    );
    assert!(!home.join("engines/github-releases/999.0.0").exists());
    assert!(!home.join("staging").exists());
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"999.0.0"}}),
    );
    let missing = run(
        &home,
        dir.path(),
        &["launcher-update", "--debug-info", "--offline"],
    );
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("not cached"));
    assert!(!home.join("staging").exists());
}

#[test]
fn diagnostics_honor_environment_offline_for_cached_and_missing_overrides() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    fixture_engine(&home, "github-releases", "1.2.3");
    let run_offline = |version: &str| {
        support::output(
            Command::new(env!("CARGO_BIN_EXE_uapkg"))
                .args(["--debug-info", "--cli-version", version])
                .current_dir(dir.path())
                .env("HOME", dir.path())
                .env("USERPROFILE", dir.path())
                .env("UAPKG_OFFLINE", "1")
                .env("PATH", ""),
        )
        .unwrap()
    };

    let cached = selected(run_offline("1.2.3"), "1.2.3");
    assert_eq!(cached["debugContext"]["offline"], true);
    assert_eq!(cached["debugContext"]["selectionReason"], "override");
    assert_eq!(cached["args"], json!(["--debug-info"]));

    let missing = run_offline("999.0.0");
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("not cached"));
    assert!(!home.join("staging").exists());
    assert!(
        !home
            .join("engines/999.0.0")
            .join(platform().unwrap())
            .exists()
    );
}

#[test]
fn diagnostics_leave_pending_update_recovery_files_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    fixture_engine(&home, "github-releases", "1.2.3");
    write(
        &home.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.3"}}),
    );
    let name = if cfg!(windows) { "uapkg.exe" } else { "uapkg" };
    let executable = dir.path().join(name);
    fs::copy(env!("CARGO_BIN_EXE_uapkg"), &executable).unwrap();
    let backup = dir.path().join("saved-launcher");
    fs::copy(&executable, &backup).unwrap();
    let digest = uapkg_launcher::archive::sha256(&executable).unwrap();
    let journal = dir.path().join("uapkg-update.json");
    write(
        &journal,
        json!({"schemaVersion":1,"executable":name,"backup":"saved-launcher","previousSha256":digest,"nextSha256":"0".repeat(64),"nextVersion":"0.2.0"}),
    );
    let before = fs::read(&journal).unwrap();
    seed_daily_checks(&home, &executable, "check.json");
    let output = support::output(
        Command::new(&executable)
            .arg("--debug-info")
            .current_dir(dir.path())
            .env("HOME", dir.path())
            .env("USERPROFILE", dir.path()),
    )
    .unwrap();
    selected(output, "1.2.3");
    assert_eq!(fs::read(journal).unwrap(), before);
    assert!(backup.exists());
    assert!(!dir.path().join("uapkg-update.lock").exists());
}

#[cfg(feature = "development")]
#[test]
fn development_binding_uses_checkout_and_reports_its_actual_version() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let binary = root.join(if cfg!(windows) { "uapkg.exe" } else { "uapkg" });
    fs::copy(env!("CARGO_BIN_EXE_uapkg"), &binary).unwrap();
    fs::write(root.join("local.cjs"), r#"
const fs=require('node:fs');
const path=require('node:path');
const args=process.argv.slice(2);
if(args.includes('--debug-info')) {
  console.log(JSON.stringify(JSON.parse(process.env.UAPKG_LAUNCHER_CONTEXT)));
} else if(args[0]==='config' && args[1]==='set' && args[2]==='launcher.defaultCliVersion' && args[4]==='--global') {
  const file=path.join(process.env.USERPROFILE || process.env.HOME,'.uapkg-development','config.json');
  const config=JSON.parse(fs.readFileSync(file,'utf8'));
  config.launcher={...config.launcher,defaultCliVersion:args[3]};
  fs.writeFileSync(file,JSON.stringify(config));
  console.log('local config writer');
} else console.log('local checkout');
"#).unwrap();
    write(
        &root.join("uapkg-install.json"),
        json!({"schemaVersion":1,"installMethod":"development","defaultCliVersion":"1.2.3","development":{"enginePath":root.join("local.cjs"),"nodePath":node_path(),"checkoutPath":root}}),
    );
    write(
        &root.join("uapkg.json"),
        json!({"kind":"project","uapkgVersion":"99.0.0"}),
    );
    let output = support::output(
        Command::new(&binary)
            .args(["--offline", "install"])
            .current_dir(root)
            .env("HOME", root)
            .env("USERPROFILE", root),
    )
    .unwrap();
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "local checkout"
    );
    let output = support::output(
        Command::new(&binary)
            .args(["version", "current"])
            .current_dir(root)
            .env("HOME", root)
            .env("USERPROFILE", root),
    )
    .unwrap();
    assert!(output.status.success());
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "1.2.3");
    let development_profile = root.join(".uapkg-development");
    fixture_engine(&development_profile, "github-releases", "2.0.0");
    write(
        &development_profile.join("config.json"),
        json!({"launcher":{"defaultCliVersion":"1.2.3"},"registry":"development"}),
    );
    let production_config = root.join(".uapkg/config.json");
    write(
        &production_config,
        json!({"launcher":{"defaultCliVersion":"8.0.0"},"registry":"production"}),
    );
    let production_before = fs::read(&production_config).unwrap();
    let output = support::output(
        Command::new(&binary)
            .args(["--offline", "version", "default", "2.0.0"])
            .current_dir(root)
            .env("HOME", root)
            .env("USERPROFILE", root),
    )
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "local config writer"
    );
    let config: Value =
        serde_json::from_slice(&fs::read(development_profile.join("config.json")).unwrap())
            .unwrap();
    assert_eq!(config["launcher"]["defaultCliVersion"], "2.0.0");
    assert_eq!(config["registry"], "development");
    assert_eq!(fs::read(production_config).unwrap(), production_before);
    let debug = support::output(
        Command::new(&binary)
            .arg("--debug-info")
            .current_dir(root)
            .env("HOME", root)
            .env("USERPROFILE", root)
            .env("UAPKG_LAUNCHER_CONTEXT", "stale-parent-context"),
    )
    .unwrap();
    assert!(
        debug.status.success(),
        "{}",
        String::from_utf8_lossy(&debug.stderr)
    );
    let context: Value = serde_json::from_slice(&debug.stdout).unwrap();
    assert_eq!(context["selectionReason"], "development");
    assert_eq!(context["selectedCliVersion"], "1.2.3");
    assert_eq!(context["engineKind"], "development");
    assert_eq!(context["installMethod"], "development");
    let launcher_path = context["launcherPath"].as_str().unwrap();
    assert!(Path::new(launcher_path).is_absolute());
    assert_eq!(
        Path::new(launcher_path).canonicalize().unwrap(),
        binary.canonicalize().unwrap()
    );
    assert_eq!(context["globalCliVersion"], "2.0.0");
    assert_eq!(context["projectCliVersion"], "99.0.0");
    for command in ["current", "list"] {
        let output = support::output(
            Command::new(&binary)
                .args(["version", command, "--cli-version=2.0.0", "--offline"])
                .current_dir(root)
                .env("HOME", root)
                .env("USERPROFILE", root),
        )
        .unwrap();
        assert!(!output.status.success(), "{command}: {output:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .contains("--cli-version is unavailable for a development checkout binding"),
            "{command}: {output:?}"
        );
    }
    fs::write(
        development_profile.join("config.json"),
        "secret-malformed-config",
    )
    .unwrap();
    fs::write(root.join("uapkg.json"), "secret-malformed-project").unwrap();
    let debug = support::output(
        Command::new(&binary)
            .arg("--debug-info")
            .current_dir(root)
            .env("HOME", root)
            .env("USERPROFILE", root),
    )
    .unwrap();
    assert!(
        debug.status.success(),
        "{}",
        String::from_utf8_lossy(&debug.stderr)
    );
    let context: Value = serde_json::from_slice(&debug.stdout).unwrap();
    assert_eq!(context["globalSettingsState"], "available");
    assert!(context["cliSource"].is_null());
    assert_eq!(context["globalCliVersion"], "latest");
    assert_eq!(context["configSource"], "local");
    assert_eq!(context["configCliVersion"], "8.0.0");
    assert_eq!(context["projectState"], "unavailable");
    assert!(context["projectCliVersion"].is_null());
    assert!(!String::from_utf8_lossy(&debug.stdout).contains("secret-malformed"));
}

#[test]
fn changing_the_default_delegates_configuration_writes_to_the_selected_engine() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join(".uapkg");
    fixture_engine(&home, "github-releases", "1.2.3");
    fixture_engine(&home, "github-releases", "2.0.0");
    let global = json!({"launcher":{"defaultCliVersion":"1.2.3"},"registry":"keep-this","term":{"quiet":true}});
    write(&home.join("config.json"), global.clone());

    // A CLI which only reports its arguments cannot mutate configuration. This
    // proves the launcher does not write behind the delegated engine's back.
    let reporting = selected(
        run(
            &home,
            dir.path(),
            &["--offline", "version", "default", "2.0.0"],
        ),
        "2.0.0",
    );
    assert_eq!(
        reporting["args"],
        json!([
            "config",
            "set",
            "launcher.defaultCliVersion",
            "2.0.0",
            "--global"
        ])
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(home.join("config.json")).unwrap()).unwrap(),
        global
    );

    let output = support::output(
        Command::new(env!("CARGO_BIN_EXE_uapkg"))
            .args(["--offline", "version", "default", "2.0.0"])
            .current_dir(dir.path())
            .env("HOME", dir.path())
            .env("USERPROFILE", dir.path())
            .env("UAPKG_TEST_CONFIG_WRITER", "1")
            .env("PATH", ""),
    )
    .unwrap();
    selected(output, "2.0.0");
    let updated: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    assert_eq!(updated["launcher"]["defaultCliVersion"], "2.0.0");
    assert_eq!(updated["registry"], global["registry"]);
    assert_eq!(updated["term"], global["term"]);
    assert!(!home.join("launcher.json").exists());
}

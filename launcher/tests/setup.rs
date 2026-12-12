mod support;

#[cfg(not(feature = "development"))]
use serde_json::json;
#[cfg(not(feature = "development"))]
use std::path::PathBuf;
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn sandboxed(exe: &Path, home: &Path, args: &[&str]) -> Output {
    let inherited_footer = r#"{"schemaVersion":1,"messages":["Notice from the parent command"]}"#;
    support::output(
        Command::new(exe)
            .args(args)
            .env("HOME", home)
            .env("USERPROFILE", home)
            .env("UAPKG_OFFLINE", "1")
            .env("UAPKG_LAUNCHER_NOTICES", inherited_footer)
            .env("UAPKG_LAUNCHER_UPDATE_NOTICES", inherited_footer)
            .env("ZDOTDIR", home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .env(
                "PATH",
                std::env::join_paths([
                    home.join("other bin"),
                    home.join("custom bin"),
                    home.join(".uapkg/bin"),
                ])
                .unwrap(),
            )
            .current_dir(home.join("project")),
    )
    .unwrap()
}

fn ok(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[cfg(not(feature = "development"))]
fn engine(home: &Path, version: &str) {
    let platform = uapkg_launcher::model::platform().unwrap();
    let root = home.join(".uapkg/engines").join(version).join(platform);
    fs::create_dir_all(&root).unwrap();
    let node = std::env::var_os("UAPKG_TEST_NODE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let output = Command::new("node")
                .args(["-p", "process.execPath"])
                .output()
                .unwrap();
            assert!(output.status.success());
            String::from_utf8(output.stdout).unwrap().trim().into()
        });
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    if fs::hard_link(&node, root.join(exe)).is_err() {
        fs::copy(node, root.join(exe)).unwrap();
    }
    fs::write(root.join("engine.json"), json!({"schemaVersion":1,"version":version,"platform":platform,"kind":"node","executable":exe,"args":["cli.cjs"]}).to_string()).unwrap();
    fs::write(
        root.join(".installed.json"),
        json!({"schemaVersion":1,"version":version,"platform":platform}).to_string(),
    )
    .unwrap();
    fs::write(root.join("cli.cjs"), r#"
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
if (argv[0] === '--version' && process.env.UAPKG_OFFLINE === '1') {
  if (process.env.UAPKG_LAUNCHER_UPDATE_NOTICES || process.env.UAPKG_LAUNCHER_NOTICES) {
    throw new Error('The setup version probe inherited notices from the parent command');
  }
  console.log(process.env.UAPKG_CLI_VERSION);
} else if (argv[0] === 'config' && argv[1] === 'set' && argv[2] === 'launcher.defaultCliVersion' && argv[4] === '--global') {
  const configPath = path.join(process.env.HOME, '.uapkg', 'config.json');
  const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  data.launcher.defaultCliVersion = argv[3];
  fs.writeFileSync(configPath, JSON.stringify(data));
} else process.exit(12);
"#).unwrap();
}

#[cfg(not(feature = "development"))]
#[test]
fn browser_setup_repair_and_uninstall_keep_the_profile_and_project_pin() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    fs::create_dir(home.join("project")).unwrap();
    fs::write(
        home.join("project/uapkg.json"),
        r#"{"kind":"project","name":"fixture","uapkgVersion":"9.9.9"}"#,
    )
    .unwrap();
    let source = home.join(if cfg!(windows) {
        "uapkg-init (1).exe"
    } else {
        "uapkg-init (1)"
    });
    let artifact = std::env::var_os("UAPKG_TEST_SETUP_LAUNCHER")
        .map(PathBuf::from)
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_uapkg").into());
    fs::copy(artifact, &source).unwrap();
    engine(home, "1.2.3");
    engine(home, "1.3.0");
    let config = home.join(".uapkg/config.json");
    fs::write(
        &config,
        r#"{"launcher":{"defaultCliVersion":"latest","autoCLIUpdate":false,"autoUpdate":{"minimumReleaseAge":"3d"}},"telemetry":false}"#,
    )
    .unwrap();
    fs::create_dir_all(home.join(".uapkg/catalog/cli")).unwrap();
    let resolution = home.join(".uapkg/catalog/cli/resolutions.json");
    fs::write(&resolution, r#"{"active":{"latest":"1.2.3"}}"#).unwrap();
    let bin = home.join("custom bin");
    let target = bin.join(if cfg!(windows) { "uapkg.exe" } else { "uapkg" });
    let install = [
        "--yes",
        "--no-modify-path",
        "--install-dir",
        bin.to_str().unwrap(),
    ];
    let other_bin = home.join("other bin");
    fs::create_dir(&other_bin).unwrap();
    let other = other_bin.join(target.file_name().unwrap());
    fs::hard_link(&source, &other).unwrap();
    // This offline profile only has an activation record. It cannot establish
    // a new selection for latest until it has a verified release index.
    let missing_index = sandboxed(&source, home, &install);
    assert!(!missing_index.status.success());
    assert!(!target.exists());
    assert_eq!(
        fs::read_to_string(&resolution).unwrap(),
        r#"{"active":{"latest":"1.2.3"}}"#
    );

    let output = sandboxed(
        &source,
        home,
        &[
            &install[..],
            &["--cli-version", "1.2.3", "--min-release-age=0"],
        ]
        .concat(),
    );
    let warning = String::from_utf8_lossy(&output.stderr);
    // Windows can supply a short temp path while setup reports the long path.
    for (prefix, suffix, expected) in [
        (
            "uapkg: warning: Your current PATH finds ",
            " first.",
            &other,
        ),
        (
            "To use the launcher installed by setup, run ",
            " by its full path.",
            &target,
        ),
    ] {
        let reported = warning
            .lines()
            .find_map(|line| line.strip_prefix(prefix)?.strip_suffix(suffix))
            .unwrap_or_else(|| panic!("{warning}"));
        assert_eq!(
            Path::new(reported).canonicalize().unwrap(),
            expected.canonicalize().unwrap(),
            "{warning}"
        );
    }
    let summary = ok(output);
    assert!(summary.contains("Global CLI selector: 1.2.3\nSelected CLI version: 1.2.3"));
    fs::remove_file(other).unwrap();
    let receipt = bin.join("uapkg-install.json");
    let sidecar = bin.join("uapkg-bootstrap.json");
    let original = fs::read(&receipt).unwrap();
    let initial_sidecar = fs::read(&sidecar).unwrap();
    // Releases through 0.3.4 reject unknown fields in the launcher receipt.
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&original).unwrap(),
        json!({"schemaVersion":1,"installMethod":"standalone"})
    );
    // Simulate a crash after config and selector activation but before the custom
    // location is committed. Retry must discover the journal and reload the restored default.
    {
        use sha2::{Digest, Sha256};
        let saved = json!({"launcher":serde_json::from_slice::<serde_json::Value>(&original).unwrap(),"bootstrap":serde_json::from_slice::<serde_json::Value>(&initial_sidecar).unwrap()});
        let recorded = PathBuf::from(saved["bootstrap"]["directory"].as_str().unwrap());
        let recorded_exe = recorded.join(target.file_name().unwrap());
        let id: String = Sha256::digest(recorded_exe.as_os_str().as_encoded_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let journal = home.join(format!(".uapkg/setup/{id}.json"));
        let before = fs::read_to_string(&config).unwrap();
        let after = before.replace("1.2.3", "9.8.7");
        let digest = &saved["bootstrap"]["launcherSha256"];
        fs::write(
            &journal,
            json!({"directory":recorded,"prior":saved,"next":saved,"beforeHash":digest,
            "afterHash":digest,"backup":null,"pathDelta":null,
            "activation":{"requested":"latest","before":"1.2.3","after":"9.8.7"},
            "config":{"before":before,"after":after}})
            .to_string(),
        )
        .unwrap();
        fs::write(&config, after).unwrap();
        fs::write(&resolution, r#"{"active":{"latest":"9.8.7"}}"#).unwrap();
        fs::remove_file(home.join(".uapkg/setup/installations.json")).unwrap();
        ok(sandboxed(&source, home, &["--yes", "--no-modify-path"]));
        assert!(!journal.exists());
        assert_eq!(fs::read_to_string(&config).unwrap(), before);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&fs::read(&resolution).unwrap()).unwrap()["active"]
                ["latest"],
            "1.2.3"
        );
    }
    ok(sandboxed(&source, home, &["--yes"]));
    assert_eq!(fs::read(&receipt).unwrap(), original);
    assert_eq!(fs::read(&sidecar).unwrap(), initial_sidecar);
    assert!(!home.join(".uapkg/bin").exists());
    #[cfg(windows)]
    {
        // Model a new console's PATH without changing the developer's HKCU or machine PATH.
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let path = std::env::join_paths([bin.clone(), system.clone()]).unwrap();
        for (shell, args) in [
            (
                system.join("cmd.exe"),
                vec!["/d", "/c", "uapkg --offline --version"],
            ),
            (
                system.join("WindowsPowerShell/v1.0/powershell.exe"),
                vec![
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "uapkg --offline --version; exit $LASTEXITCODE",
                ],
            ),
        ] {
            let output = support::output(
                Command::new(shell)
                    .args(args)
                    .env("HOME", home)
                    .env("USERPROFILE", home)
                    .env("PATH", &path)
                    .env("UAPKG_OFFLINE", "1")
                    .current_dir(home),
            )
            .unwrap();
            assert_eq!(ok(output).trim(), "1.2.3");
        }
    }
    ok(sandboxed(&source, home, &install));
    assert_eq!(fs::read(&receipt).unwrap(), original);
    ok(sandboxed(
        &target,
        home,
        &[
            "--offline",
            "launcher",
            "--min-release-age",
            "1w2d",
            "repair",
            "--yes",
            "--no-modify-path",
            "--",
        ],
    ));
    assert_eq!(fs::read(&receipt).unwrap(), original);
    ok(sandboxed(
        &target,
        home,
        &[
            "--cli-version",
            "1.3.0",
            "launcher",
            "--offline",
            "setup",
            "--yes",
            "--no-modify-path",
        ],
    ));
    assert_eq!(
        ok(sandboxed(&target, home, &["version", "default"])).trim(),
        "1.3.0"
    );
    let after = fs::read(&config).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&after).unwrap()["telemetry"],
        false
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&after).unwrap()["launcher"]["autoUpdate"]["minimumReleaseAge"],
        "3d"
    );
    assert!(
        fs::read_to_string(home.join("project/uapkg.json"))
            .unwrap()
            .contains("9.9.9")
    );
    fs::write(bin.join("unrelated"), b"keep").unwrap();
    let failed = sandboxed(
        &source,
        home,
        &[&install[..], &["--cli-version", "2.0.0"]].concat(),
    );
    assert!(!failed.status.success());
    assert_eq!(fs::read(&config).unwrap(), after);
    assert!(target.is_file() && receipt.is_file());
    ok(sandboxed(
        &target,
        home,
        &["launcher", "uninstall", "--yes"],
    ));
    assert!(!target.exists() && !receipt.exists() && !sidecar.exists());
    assert!(home.join(".uapkg/engines/1.2.3").is_dir() && bin.join("unrelated").is_file());
    assert_eq!(fs::read(config).unwrap(), after);
}

#[test]
fn identity_probes_and_setup_help_work_before_loading_any_profile() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    fs::create_dir(home.join("project")).unwrap();
    let source = Path::new(env!("CARGO_BIN_EXE_uapkg"));
    assert!(
        !sandboxed(source, home, &["launcher", "setup", "--", "--help"])
            .status
            .success()
    );
    let help = ok(sandboxed(source, home, &["launcher", "setup", "--help"]));
    assert!(help.contains("--no-modify-path"));
    assert!(help.contains("--min-release-age <duration>"));
    assert!(ok(sandboxed(source, home, &["launcher", "repair", "--help"])).contains("--yes"));
    assert!(!home.join(".uapkg").exists());
}

#[cfg(not(feature = "development"))]
#[test]
fn no_setup_changes_to_foreign_manual_or_development_installations() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    fs::create_dir(home.join("project")).unwrap();
    let source = Path::new(env!("CARGO_BIN_EXE_uapkg"));
    for (name, method) in [
        ("manual", None),
        ("brew", Some("homebrew")),
        (".uapkg-development", None),
    ] {
        let bin = home.join(name);
        fs::create_dir(&bin).unwrap();
        let target = bin.join(if cfg!(windows) { "uapkg.exe" } else { "uapkg" });
        fs::write(&target, b"owner").unwrap();
        if let Some(method) = method {
            fs::write(
                bin.join("uapkg-install.json"),
                json!({"schemaVersion":1,"installMethod":method}).to_string(),
            )
            .unwrap();
        }
        let run = sandboxed(
            source,
            home,
            &[
                "launcher",
                "setup",
                "--yes",
                "--no-modify-path",
                "--install-dir",
                bin.to_str().unwrap(),
            ],
        );
        assert!(!run.status.success());
        assert_eq!(fs::read(target).unwrap(), b"owner");
    }
}

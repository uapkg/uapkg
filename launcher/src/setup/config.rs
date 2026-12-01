use crate::{
    engines::{self, InstalledEngine},
    storage::ContextPaths,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path,
    process::Stdio,
};

/// The CLI is the only component that decides how to edit global configuration.
/// Stage its exact output in a private profile and atomically publish those bytes.
#[derive(Serialize, Deserialize)]
pub(super) struct Change {
    before: Option<String>,
    after: String,
}

fn contents(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn replace(path: &Path, value: Option<&str>) -> Result<()> {
    if let Some(value) = value {
        let mut staged = tempfile::NamedTempFile::new_in(
            path.parent().context("Missing configuration parent.")?,
        )?;
        if let Ok(meta) = fs::metadata(path) {
            fs::set_permissions(staged.path(), meta.permissions())?;
        }
        staged.write_all(value.as_bytes())?;
        staged.as_file().sync_all()?;
        staged.persist(path).map_err(|error| error.error)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

impl Change {
    pub fn stage(context: &ContextPaths, engine: &InstalledEngine, selector: &str) -> Result<Self> {
        let config = context.home.join("config.json");
        super::receipt::regular(&config)?;
        let before = contents(&config)?;
        let isolated = tempfile::Builder::new()
            .prefix("config-")
            .tempdir_in(&context.home)?;
        let profile = isolated.path().join(".uapkg");
        fs::create_dir(&profile)?;
        let staged = profile.join("config.json");
        if let Some(prior) = before.as_ref() {
            fs::write(&staged, prior)?;
        }
        let result = engines::engine_command(context, engine, &[])?
            .args([
                "config",
                "set",
                "launcher.defaultCliVersion",
                selector,
                "--global",
            ])
            .env("HOME", isolated.path())
            .env("USERPROFILE", isolated.path())
            .env("UAPKG_OFFLINE", "1")
            .current_dir(isolated.path())
            .stdin(Stdio::null())
            .output()?;
        ensure!(
            result.status.success(),
            "The CLI could not save the requested global default: {}",
            String::from_utf8_lossy(&result.stderr).trim()
        );
        let after = fs::read_to_string(&staged)?;
        let parsed: serde_json::Value = serde_json::from_str(after.trim_start_matches('\u{feff}'))?;
        ensure!(
            parsed["launcher"]["defaultCliVersion"].as_str() == Some(selector),
            "The CLI did not persist the requested global selector."
        );
        Ok(Self { before, after })
    }
    pub fn apply(&self, context: &ContextPaths) -> Result<()> {
        let path = context.home.join("config.json");
        ensure!(
            contents(&path)? == self.before,
            "Global configuration changed during setup. Retry to use the new settings."
        );
        replace(&path, Some(&self.after))
    }
    pub fn undo(&self, context: &ContextPaths) -> Result<()> {
        let path = context.home.join("config.json");
        let current = contents(&path)?;
        if current.as_ref() == Some(&self.after) {
            replace(&path, self.before.as_deref())?;
        } else if current != self.before {
            eprintln!(
                "uapkg: Global configuration changed independently during setup. Your edits were preserved."
            );
        }
        Ok(())
    }
}

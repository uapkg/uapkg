use crate::{
    catalog::{self, Resolution},
    engines::{self, InstalledEngine},
    maintenance,
    model::Settings,
    notices,
    routing::{self, Invocation, Scope, VersionSelection},
    storage::ContextPaths,
    transfer::Transfer,
    update_policy::UpdatePolicy,
};
use anyhow::Result;
use std::path::Path;

pub(crate) struct PreparedCli {
    pub selection: VersionSelection,
    pub resolution: Resolution,
    pub installed: InstalledEngine,
}

pub(crate) fn prepare(
    context: &ContextPaths,
    invocation: &Invocation,
    settings: &Settings,
    cwd: &Path,
    refreshed: maintenance::RefreshState,
    update_policy: &UpdatePolicy,
    transfer: Transfer,
) -> Result<PreparedCli> {
    let acquisition = Transfer::explicit().with_progress(update_policy.show);
    prepare_with(
        context,
        invocation,
        settings,
        cwd,
        |version, offline, explicit| {
            catalog::resolve_with_transfer(context, "cli", version, offline, explicit, acquisition)
        },
        update_policy
            .check
            .then_some(|resolution: &mut Resolution| {
                maintenance::maintain_cli(
                    context,
                    resolution,
                    settings.auto_cli_update,
                    refreshed,
                    settings.minimum_release_age,
                    transfer,
                )
            }),
        |version, offline, reason| {
            engines::ensure_installed_with_reason(context, version, offline, reason, acquisition)
        },
    )
}

// Only acquisition boundaries are replaceable: selection, cache transactions,
// and successful alias activation use the same path for diagnostics and commands.
fn prepare_with(
    context: &ContextPaths,
    invocation: &Invocation,
    settings: &Settings,
    cwd: &Path,
    resolve: impl FnOnce(&str, bool, bool) -> Result<Resolution>,
    update: Option<impl FnOnce(&mut Resolution) -> Option<InstalledEngine>>,
    install: impl FnOnce(&str, bool, &str) -> Result<InstalledEngine>,
) -> Result<PreparedCli> {
    let scope = match invocation.scope() {
        Scope::Launcher => Scope::Global,
        scope => scope,
    };
    let mut selection = routing::select(invocation, scope, cwd, context.default_version(settings))?;
    let default_latest = selection.uses_default_latest();
    let active = if default_latest {
        catalog::active_version(context, "cli", "latest")?
    } else {
        None
    };
    let required_fallback = match active.as_deref() {
        Some(version) => catalog::index(context, "cli", true)?
            .is_some_and(|index| index.ensure_runnable(version).is_err()),
        None => false,
    };
    let known_active = !required_fallback
        && active
            .as_deref()
            .map(|version| engines::installed(context, version))
            .transpose()?
            .flatten()
            .is_some();
    let mut resolution = resolve(
        &selection.version,
        // A healthy installed tracking version is runnable from cache. Daily
        // maintenance owns its discovery and must not trigger a second lookup.
        invocation.offline || known_active,
        !default_latest || (!known_active && !required_fallback),
    )?;
    if known_active {
        // Optional stable-update reminders belong to maintenance; policy
        // notices still apply to diagnostics and disabled automatic updates.
        notices::warnings_only(&mut resolution.messages);
    }
    let updated = if known_active {
        update.and_then(|maintain| maintain(&mut resolution))
    } else {
        None
    };
    let installed = match updated {
        Some(installed) => installed,
        None => install(
            &resolution.version,
            invocation.offline,
            &selection.install_reason(&resolution.version),
        )?,
    };
    selection.version.clone_from(&resolution.version);
    catalog::activate(context, "cli", &resolution)?;
    Ok(PreparedCli {
        selection,
        resolution,
        installed,
    })
}

#[cfg(test)]
mod tests;

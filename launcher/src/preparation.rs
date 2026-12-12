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
    let minimum_age = invocation.minimum_release_age(settings.minimum_release_age);
    prepare_with(
        context,
        invocation,
        settings,
        cwd,
        |version, offline, explicit| {
            let mut resolution = catalog::resolve_cli(
                context,
                version,
                offline,
                explicit,
                minimum_age,
                acquisition,
            )?;
            notices::emit_selection(&mut resolution.messages, update_policy.show);
            Ok(resolution)
        },
        update_policy
            .check
            .then_some(|resolution: &mut Resolution| {
                maintenance::maintain_cli(
                    context,
                    resolution,
                    settings.auto_cli_update,
                    refreshed,
                    minimum_age,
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
    let mut resolution = resolve(
        &selection.version,
        invocation.offline,
        !selection.uses_default_latest() || invocation.minimum_release_age_arg().is_some(),
    )?;
    let reused = resolution.reuses_active_cli();
    let updated = if reused {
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
    // A delegated command may run latest with a one-off release age. The
    // default activation remains the one chosen under the configured policy.
    let temporary_latest =
        resolution.requested == "latest" && invocation.minimum_release_age_arg().is_some();
    if !reused && !temporary_latest {
        catalog::activate(context, "cli", &resolution)?;
    }
    Ok(PreparedCli {
        selection,
        resolution,
        installed,
    })
}

#[cfg(test)]
mod tests;

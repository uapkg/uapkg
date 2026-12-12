use crate::{
    github,
    model::{exact_version, read_json},
    notices::Notice,
    release_age::MinimumReleaseAge,
    storage::{ContextPaths, ExtraFields, atomic_json, lock, preserve_json_fields},
    transfer::Transfer,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

mod cli_latest;

// Local listings can include unresolved selectors alongside installed versions.
// Invalid metadata and malformed local state still propagate as errors.
enum Lookup {
    Resolved(Resolution),
    Unavailable(String),
}

impl Lookup {
    fn required(self) -> Result<Resolution> {
        match self {
            Self::Resolved(value) => Ok(value),
            Self::Unavailable(reason) => anyhow::bail!(reason),
        }
    }

    fn optional(self) -> Option<Resolution> {
        match self {
            Self::Resolved(value) => Some(value),
            Self::Unavailable(_) => None,
        }
    }
}

pub const PLATFORMS: &[&str] = &[
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "linux-x64-musl",
    "win-arm64",
    "win-x64",
];
// Historical signed metadata keeps its original identifiers. Recognizing those
// records does not make them aliases for the current executable's platform.
pub const KNOWN_PLATFORMS: &[&str] = &[
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "linux-x64-musl",
    "win-arm64",
    "win-x64",
    "win32-arm64",
    "win32-x64",
];
#[derive(Debug, PartialEq, Eq)]
pub enum Selector {
    Exact,
    Latest,
    Preview { base: String, stage: String },
}
pub fn selector(value: &str) -> Result<Selector> {
    if value == "latest" {
        return Ok(Selector::Latest);
    }
    let version = exact_version(value)?;
    if matches!(version.pre.as_str(), "alpha" | "beta") {
        ensure!(
            version.build.is_empty(),
            "Preview aliases cannot contain build metadata."
        );
        return Ok(Selector::Preview {
            base: format!("{}.{}.{}", version.major, version.minor, version.patch),
            stage: version.pre.to_string(),
        });
    }
    if !version.pre.is_empty() {
        let mut parts = version.pre.as_str().split('.');
        ensure!(
            matches!(parts.next(), Some("alpha" | "beta"))
                && parts.clone().count() == 1
                && parts.all(|part| part.bytes().all(|byte| byte.is_ascii_digit())),
            "Use an exact stable version, numbered alpha/beta version, latest, or a base-scoped alpha/beta selector."
        );
    }
    Ok(Selector::Exact)
}
fn exact(value: &str) -> Result<semver::Version> {
    ensure!(
        selector(value)? == Selector::Exact,
        "Catalog versions must be exact releases."
    );
    exact_version(value)
}
fn base(version: &semver::Version) -> String {
    format!("{}.{}.{}", version.major, version.minor, version.patch)
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseStatus {
    pub at: String,
    pub reason: String,
    #[serde(flatten, default)]
    pub extra_fields: ExtraFields,
}

impl ReleaseStatus {
    pub fn display_reason(&self) -> String {
        self.reason.chars().filter(|character| !matches!(*character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
            .map(|character| if character.is_control() { ' ' } else { character }).take(500).collect()
    }
    fn validate(&self) -> Result<()> {
        let bytes = self.at.as_bytes();
        let parts = if matches!(bytes.len(), 20 | 24)
            && bytes[4] == b'-'
            && bytes[7] == b'-'
            && bytes[10] == b'T'
            && bytes[13] == b':'
            && bytes[16] == b':'
            && bytes[bytes.len() - 1] == b'Z'
            && (bytes.len() == 20 || bytes[19] == b'.')
            && bytes.iter().enumerate().all(|(i, c)| {
                matches!(i, 4 | 7 | 10 | 13 | 16)
                    || i == bytes.len() - 1
                    || (bytes.len() == 24 && i == 19)
                    || c.is_ascii_digit()
            }) {
            Some((
                self.at[0..4].parse::<u32>()?,
                self.at[5..7].parse::<u32>()?,
                self.at[8..10].parse::<u32>()?,
                self.at[11..13].parse::<u32>()?,
                self.at[14..16].parse::<u32>()?,
                self.at[17..19].parse::<u32>()?,
            ))
        } else {
            None
        };
        let valid = parts.is_some_and(|(year, month, day, hour, minute, second)| {
            let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
            let days = match month {
                4 | 6 | 9 | 11 => 30,
                2 if leap => 29,
                2 => 28,
                1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
                _ => 0,
            };
            day >= 1 && day <= days && hour < 24 && minute < 60 && second < 60
        });
        ensure!(
            valid,
            "Invalid release status timestamp; use a full UTC timestamp."
        );
        ensure!(
            !self.reason.trim().is_empty(),
            "Release status reason cannot be empty."
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub version: String,
    // Publication time is optional policy input, not acquisition/integrity evidence.
    #[serde(default)]
    pub date: String,
    pub files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yanked: Option<ReleaseStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quarantined: Option<ReleaseStatus>,
    #[serde(flatten, default)]
    pub extra_fields: ExtraFields,
}
impl Release {
    pub fn unavailable(&self) -> Option<(&'static str, &ReleaseStatus)> {
        self.quarantined
            .as_ref()
            .map(|status| ("quarantined", status))
            .or_else(|| self.yanked.as_ref().map(|status| ("yanked", status)))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    pub schema_version: u32,
    pub product: String,
    pub aliases: BTreeMap<String, String>,
    pub releases: Vec<Release>,
    #[serde(flatten, default)]
    pub extra_fields: ExtraFields,
}
impl Index {
    pub fn validate(&self, product: &str) -> Result<()> {
        ensure!(
            self.schema_version == 1 && self.product == product,
            "Catalog product or schema does not match the request."
        );
        let mut versions = BTreeSet::new();
        for release in &self.releases {
            exact(&release.version)?;
            ensure!(
                versions.insert(&release.version),
                "Duplicate catalog release."
            );
            let mut platforms = BTreeSet::new();
            for status in [&release.yanked, &release.quarantined]
                .into_iter()
                .flatten()
            {
                status.validate()?;
            }
            ensure!(
                release.files.is_empty() == release.quarantined.is_some(),
                "A quarantined catalog release must have no platforms; other releases must contain platforms."
            );
            for platform in &release.files {
                ensure!(
                    KNOWN_PLATFORMS.contains(&platform.as_str()) && platforms.insert(platform),
                    "Invalid or duplicate release platform."
                );
            }
        }
        for (alias, target) in &self.aliases {
            let version = exact(target)?;
            ensure!(
                versions.contains(target),
                "Alias target is not in the release index."
            );
            ensure!(
                self.release(target)
                    .is_some_and(|release| release.unavailable().is_none()),
                "Alias target must not be yanked or quarantined."
            );
            match selector(alias)? {
                Selector::Latest => ensure!(
                    version.pre.is_empty(),
                    "Latest must target a stable release."
                ),
                Selector::Preview {
                    base: requested,
                    stage,
                } => ensure!(
                    base(&version) == requested
                        && (version.pre.is_empty()
                            || version.pre.as_str().starts_with(&format!("{stage}."))),
                    "Preview aliases must remain in their base version and stage."
                ),
                Selector::Exact => anyhow::bail!("Exact versions cannot be aliases."),
            }
        }
        Ok(())
    }
    pub fn target(&self, selector: &str) -> Result<String> {
        self.aliases
            .get(selector)
            .cloned()
            .with_context(|| format!("No published alias is available for {selector}."))
    }
    pub fn supports(&self, version: &str, platform: &str) -> Result<()> {
        let release = self
            .releases
            .iter()
            .find(|release| release.version == version)
            .with_context(|| format!("Release {version} is not in the published index."))?;
        if let Some(status) = &release.quarantined {
            anyhow::bail!(
                "Release {version} is quarantined: {}. Download and execution are refused.",
                status.display_reason()
            );
        }
        ensure!(
            release.files.iter().any(|file| file == platform),
            "Release {version} is unavailable for {platform}."
        );
        Ok(())
    }

    pub fn release(&self, version: &str) -> Option<&Release> {
        self.releases
            .iter()
            .find(|release| release.version == version)
    }

    pub fn ensure_runnable(&self, version: &str) -> Result<()> {
        if let Some((kind, status)) = self.release(version).and_then(Release::unavailable) {
            anyhow::bail!(
                "Release {version} is {kind}: {}. Execution is refused.",
                status.display_reason()
            );
        }
        Ok(())
    }

    /// Moderation never changes channels or treats build metadata as precedence.
    pub fn resolve_release(&self, version: &str, platform: &str) -> Result<(String, Vec<Notice>)> {
        let Some((kind, status)) = self.release(version).and_then(Release::unavailable) else {
            return Ok((version.into(), Vec::new()));
        };
        let current = exact(version)?;
        let stage = current.pre.as_str().split('.').next().unwrap_or_default();
        let mut candidates = self
            .releases
            .iter()
            .filter_map(|release| {
                if release.unavailable().is_some()
                    || !release.files.iter().any(|file| file == platform)
                {
                    return None;
                }
                let candidate = exact(&release.version).ok()?;
                let channel = if current.pre.is_empty() {
                    candidate.pre.is_empty()
                } else {
                    base(&candidate) == base(&current)
                        && candidate.pre.as_str().starts_with(&format!("{stage}."))
                };
                (channel && candidate.cmp_precedence(&current).is_lt())
                    .then_some((candidate, release))
            })
            .collect::<Vec<_>>();
        candidates.sort_by(|(a, left), (b, right)| {
            b.cmp_precedence(a)
                .then_with(|| left.version.cmp(&right.version))
        });
        let replacement = candidates.first().map(|(_, release)| release.version.clone())
            .with_context(|| format!("Release {version} is {kind}: {}. No previous un-yanked, un-quarantined release is available for {platform} in this channel.", status.display_reason()))?;
        Ok((
            replacement.clone(),
            vec![Notice::Warning(format!(
                "The requested {} release is {kind}: {version} -> {replacement}. Reason: {}",
                self.product,
                status.display_reason()
            ))],
        ))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Replacements {
    pub schema_version: u32,
    pub product: String,
    pub replacements: BTreeMap<String, String>,
    #[serde(flatten, default)]
    pub extra_fields: ExtraFields,
}
impl Replacements {
    pub fn validate(&self, product: &str) -> Result<()> {
        ensure!(
            self.schema_version == 1 && self.product == product,
            "Replacement product or schema does not match the request."
        );
        for (requested, target) in &self.replacements {
            let requested = exact(requested)?;
            let target = exact(target)?;
            ensure!(
                !requested.pre.is_empty()
                    && target.pre.is_empty()
                    && base(&requested) == base(&target),
                "Preview replacement must target the stable release of the same base version."
            );
        }
        Ok(())
    }
}
fn optional<T: serde::de::DeserializeOwned>(
    context: &ContextPaths,
    product: &str,
    name: &str,
    offline: bool,
    transfer: Transfer,
    validate: impl Fn(&T) -> Result<()>,
) -> Result<Option<T>> {
    match github::document_validated_with_transfer(
        context, product, name, offline, transfer, validate,
    ) {
        Ok(value) => Ok(Some(value)),
        Err(error)
            if error.chain().any(|cause| {
                cause
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            }) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}
pub fn index(context: &ContextPaths, product: &str, offline: bool) -> Result<Option<Index>> {
    index_with_transfer(
        context,
        product,
        offline,
        Transfer::explicit().with_progress(false),
    )
}

pub(crate) fn index_with_transfer(
    context: &ContextPaths,
    product: &str,
    offline: bool,
    transfer: Transfer,
) -> Result<Option<Index>> {
    optional(
        context,
        product,
        "index.json",
        offline,
        transfer,
        |index: &Index| index.validate(product),
    )
}

pub fn replacements(
    context: &ContextPaths,
    product: &str,
    offline: bool,
) -> Result<Option<Replacements>> {
    replacements_with_transfer(
        context,
        product,
        offline,
        Transfer::explicit().with_progress(false),
    )
}

fn replacements_with_transfer(
    context: &ContextPaths,
    product: &str,
    offline: bool,
    transfer: Transfer,
) -> Result<Option<Replacements>> {
    optional(
        context,
        product,
        "replacements.json",
        offline,
        transfer,
        |replacements: &Replacements| replacements.validate(product),
    )
}

pub(crate) fn refresh_index(
    context: &ContextPaths,
    product: &str,
    transfer: Transfer,
) -> Result<Index> {
    github::refresh_document_with_transfer(
        context,
        product,
        "index.json",
        transfer,
        |index: &Index| index.validate(product),
    )
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Resolutions {
    #[serde(default)]
    active: BTreeMap<String, String>,
    #[serde(flatten, default)]
    extra_fields: ExtraFields,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Tracking {
    pub(crate) selector: String,
    pub(crate) version: String,
    #[serde(flatten, default)]
    pub(crate) extra_fields: ExtraFields,
}
#[derive(Debug)]
pub(crate) enum CliLatest {
    Active,
    /// The activation observed when resolving against the signed index.
    Selected {
        previous: Option<String>,
    },
    /// An automatic download belongs to the activation that triggered it.
    Automatic {
        previous: String,
    },
}

#[derive(Debug)]
pub struct Resolution {
    pub requested: String,
    pub version: String,
    pub messages: Vec<Notice>,
    pub(crate) cli_latest: Option<CliLatest>,
}

impl Resolution {
    pub(crate) fn reuses_active_cli(&self) -> bool {
        matches!(self.cli_latest, Some(CliLatest::Active))
    }
}

fn read_resolutions(path: &std::path::Path) -> Result<Resolutions> {
    match read_json(path) {
        Ok(state) => Ok(state),
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            Ok(Resolutions::default())
        }
        Err(error) => Err(error),
    }
}

pub fn active_version(
    context: &ContextPaths,
    product: &str,
    requested: &str,
) -> Result<Option<String>> {
    let path = context
        .home
        .join("catalog")
        .join(product)
        .join("resolutions.json");
    let active = read_resolutions(&path)?.active.remove(requested);
    if let Some(version) = &active {
        exact(version)?;
    }
    Ok(active)
}

/// Only restore the selector activated by this installer. Concurrent updates to
/// other selectors (or an intervening update of this selector) remain intact.
#[derive(Deserialize, Serialize)]
pub(crate) struct ActivationChange {
    requested: String,
    before: Option<String>,
    after: String,
}

impl ActivationChange {
    pub(crate) fn capture(context: &ContextPaths, resolution: &Resolution) -> Result<Option<Self>> {
        if selector(&resolution.requested)? == Selector::Exact {
            return Ok(None);
        }
        let before = active_version(context, "cli", &resolution.requested)?;
        if before.as_deref() == Some(&resolution.version) {
            return Ok(None);
        }
        Ok(Some(Self {
            requested: resolution.requested.clone(),
            before,
            after: resolution.version.clone(),
        }))
    }
    pub(crate) fn undo(&self, context: &ContextPaths) -> Result<()> {
        let directory = context.home.join("catalog/cli");
        let _lock = lock(&directory.join("resolutions.lock"))?;
        let path = directory.join("resolutions.json");
        let mut state = read_resolutions(&path)?;
        if state.active.get(&self.requested) == Some(&self.after) {
            if let Some(old) = &self.before {
                state.active.insert(self.requested.clone(), old.clone());
            } else {
                state.active.remove(&self.requested);
            }
            atomic_json(&path, &state)?;
        }
        Ok(())
    }
}

/// Stable tracking is activated only after a successful installation.
/// Preview movement is entirely published metadata; no local retirement clock exists.
pub fn resolve(
    context: &ContextPaths,
    product: &str,
    requested: &str,
    offline: bool,
    explicit: bool,
) -> Result<Resolution> {
    let transfer = Transfer::explicit().with_progress(false);
    lookup(
        context, product, requested, offline, explicit, None, transfer,
    )?
    .required()
}

pub(crate) fn resolve_cli(
    context: &ContextPaths,
    requested: &str,
    offline: bool,
    explicit: bool,
    minimum_age: MinimumReleaseAge,
    transfer: Transfer,
) -> Result<Resolution> {
    lookup(
        context,
        "cli",
        requested,
        offline,
        explicit,
        Some(minimum_age),
        transfer,
    )?
    .required()
}

#[cfg(test)]
pub(crate) fn cached_resolution(
    context: &ContextPaths,
    product: &str,
    requested: &str,
) -> Result<Option<Resolution>> {
    let transfer = Transfer::explicit().with_progress(false);
    Ok(lookup(context, product, requested, true, false, None, transfer)?.optional())
}

pub(crate) fn cached_cli_selection(
    context: &ContextPaths,
    requested: &str,
    explicit: bool,
    minimum_age: MinimumReleaseAge,
) -> Result<Option<Resolution>> {
    let transfer = Transfer::explicit().with_progress(false);
    Ok(lookup(
        context,
        "cli",
        requested,
        true,
        explicit,
        Some(minimum_age),
        transfer,
    )?
    .optional())
}

fn lookup(
    context: &ContextPaths,
    product: &str,
    requested: &str,
    offline: bool,
    explicit: bool,
    minimum_age: Option<MinimumReleaseAge>,
    transfer: Transfer,
) -> Result<Lookup> {
    github::product(product)?;
    let kind = selector(requested)?;
    let mut published = index(context, product, true)?;
    if kind == Selector::Latest && product == "cli" {
        let age = match minimum_age {
            Some(age) => age,
            None => context.settings()?.minimum_release_age,
        };
        return cli_latest::lookup(context, published, offline, explicit, age, transfer);
    }
    if published.is_none() && !offline && kind != Selector::Exact {
        published = index_with_transfer(context, product, false, transfer)?;
    }
    let mut messages = Vec::new();
    let version = match kind {
        Selector::Exact => {
            if exact_version(requested)?.pre.is_empty() {
                requested.to_owned()
            } else if let Some(replacements) =
                replacements_with_transfer(context, product, offline, transfer)?
            {
                if let Some(target) = replacements.replacements.get(requested) {
                    messages.push(Notice::Info(format!("The requested {product} preview has retired: {requested} -> {target}. Update the configured version selector.")));
                    target.clone()
                } else {
                    requested.to_owned()
                }
            } else {
                requested.to_owned()
            }
        }
        Selector::Latest | Selector::Preview { .. } => {
            let latest = published
                .as_ref()
                .and_then(|index| index.aliases.get(requested).cloned());
            let active = active_version(context, product, requested)?;
            if kind == Selector::Latest
                && !explicit
                && let Some(active) = &active
            {
                if let Some(latest) = &latest
                    && exact_version(latest)?
                        .cmp_precedence(&exact_version(active)?)
                        .is_gt()
                {
                    messages.push(Notice::Info(format!("A new launcher version is available: {active} -> {latest}. Run `uapkg launcher-update` to update.")));
                }
                active.clone()
            } else {
                let Some(version) = latest.or(active) else {
                    return Ok(Lookup::Unavailable(format!(
                        "No verified resolution is cached for {product} {requested}. Connect to releases.uapkg.dev and retry."
                    )));
                };
                version
            }
        }
    };
    let version = if let Some(index) = &published {
        let (version, notices) = index.resolve_release(&version, crate::model::platform()?)?;
        messages.extend(notices);
        version
    } else {
        version
    };
    if let Selector::Preview { .. } = selector(requested)?
        && exact_version(&version)?.pre.is_empty()
    {
        messages.push(Notice::Info(format!("The requested {product} preview is now stable: {requested} -> {version}. Update the configured version selector.")));
    }
    Ok(Lookup::Resolved(Resolution {
        requested: requested.to_owned(),
        version,
        messages,
        cli_latest: None,
    }))
}
pub fn activate(context: &ContextPaths, product: &str, resolution: &Resolution) -> Result<()> {
    if let Some(index) = index(context, product, true)? {
        index.ensure_runnable(&resolution.version)?;
    }
    if product == "launcher" {
        let directory = context.home.join("catalog/launcher");
        let _lock = lock(&directory.join("tracking.lock"))?;
        let path = directory.join("tracking.json");
        let tracking = Tracking {
            selector: resolution.requested.clone(),
            version: resolution.version.clone(),
            extra_fields: ExtraFields::new(),
        };
        atomic_json(&path, &preserve_json_fields(&path, &tracking)?)?;
    }
    if selector(&resolution.requested)? == Selector::Exact {
        return Ok(());
    }
    let candidate = exact(&resolution.version)?;
    let directory = context.home.join("catalog").join(product);
    let _lock = lock(&directory.join("resolutions.lock"))?;
    let path = directory.join("resolutions.json");
    let mut state = read_resolutions(&path)?;
    let index = index(context, product, true)?;
    if let Some(index) = &index {
        index.ensure_runnable(&resolution.version)?;
    }
    let active = state.active.get(&resolution.requested);
    if active == Some(&resolution.version)
        || matches!(&resolution.cli_latest, Some(CliLatest::Automatic { previous }) if Some(previous) != active)
    {
        return Ok(());
    }
    // A fresh request may deliberately select an older version under today's
    // policy. Otherwise protect an intervening healthy newer activation.
    let replaces_observed = matches!(&resolution.cli_latest, Some(CliLatest::Selected { previous }) if previous.as_ref() == active);
    if product == "cli"
        && resolution.requested == "latest"
        && !replaces_observed
        && let Some(active) = active
        && !candidate.cmp_precedence(&exact(active)?).is_gt()
        && !index
            .as_ref()
            .is_some_and(|index| index.ensure_runnable(active).is_err())
    {
        return Ok(());
    }
    state
        .active
        .insert(resolution.requested.clone(), resolution.version.clone());
    atomic_json(&path, &state)
}

#[cfg(test)]
pub(crate) fn cache_moderated_fixture(context: &ContextPaths, product: &str) -> Index {
    let (bytes, signature) = match product {
        "cli" => (
            include_str!("../../tools/release/fixtures/moderated-cli.json"),
            include_str!("../../tools/release/fixtures/moderated-cli.json.minisig"),
        ),
        "launcher" => (
            include_str!("../../tools/release/fixtures/moderated-launcher.json"),
            include_str!("../../tools/release/fixtures/moderated-launcher.json.minisig"),
        ),
        _ => panic!("Unknown fixture product"),
    };
    atomic_json(
        &context
            .home
            .join("catalog")
            .join(product)
            .join("index.json.verified.json"),
        &serde_json::json!({"bytes":bytes,"signature":signature}),
    )
    .unwrap();
    index(context, product, true).unwrap().unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    fn context(root: &std::path::Path) -> ContextPaths {
        ContextPaths {
            home: root.to_owned(),
            executable: root.join("uapkg"),
            receipt: None,
        }
    }
    fn cached(context: &ContextPaths, name: &str, bytes: &str, signature: &str) {
        atomic_json(
            &context
                .home
                .join("catalog/cli")
                .join(format!("{name}.verified.json")),
            &serde_json::json!({"bytes":bytes,"signature":signature}),
        )
        .unwrap();
    }
    fn published(context: &ContextPaths) {
        cached(
            context,
            "index.json",
            include_str!("../../tools/release/fixtures/index.json"),
            include_str!("../../tools/release/fixtures/index.json.minisig"),
        );
        cached(
            context,
            "replacements.json",
            include_str!("../../tools/release/fixtures/replacements.json"),
            include_str!("../../tools/release/fixtures/replacements.json.minisig"),
        );
    }
    #[test]
    fn shared_catalog_contract_and_separate_keys() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../tools/release/fixtures/catalog-contract.json"
        ))
        .unwrap();
        for version in fixture["validVersions"].as_array().unwrap() {
            assert!(exact(version.as_str().unwrap()).is_ok(), "{version}");
        }
        for version in fixture["invalidVersions"].as_array().unwrap() {
            assert!(exact(version.as_str().unwrap()).is_err(), "{version}");
        }
        let index: Index = serde_json::from_value(fixture["index"].clone()).unwrap();
        index.validate("cli").unwrap();
        for value in fixture["validStatusIndexes"].as_array().unwrap() {
            serde_json::from_value::<Index>(value.clone())
                .unwrap()
                .validate("cli")
                .unwrap();
        }
        for value in fixture["invalidStatusIndexes"].as_array().unwrap() {
            assert!(
                serde_json::from_value::<Index>(value.clone())
                    .map_err(anyhow::Error::from)
                    .and_then(|index| index.validate("cli"))
                    .is_err(),
                "{value}"
            );
        }
        assert!(index.validate("launcher").is_err());
        let payload = include_bytes!("../../tools/release/fixtures/index.json");
        let signature = include_str!("../../tools/release/fixtures/index.json.minisig");
        github::verify(
            payload,
            signature,
            include_str!("../../tools/release/fixtures/metadata.pub"),
        )
        .unwrap();
        assert!(
            github::verify(
                payload,
                signature,
                include_str!("../../tools/release/fixtures/artifact.pub")
            )
            .is_err()
        );
        let sums = include_bytes!("../../tools/release/fixtures/SHASUMS256.txt");
        let signature = include_str!("../../tools/release/fixtures/SHASUMS256.txt.minisig");
        github::verify(
            sums,
            signature,
            include_str!("../../tools/release/fixtures/artifact.pub"),
        )
        .unwrap();
        assert!(
            github::verify(
                sums,
                signature,
                include_str!("../../tools/release/fixtures/metadata.pub")
            )
            .is_err()
        );
    }

    #[test]
    fn historical_and_current_catalogs_coexist_without_platform_aliases() {
        let mut index: Index =
            serde_json::from_str(include_str!("../../tools/release/fixtures/index.json")).unwrap();
        index.releases.push(Release {
            version: "3.0.0".into(),
            date: "2026-11-17".into(),
            yanked: None,
            quarantined: None,
            extra_fields: ExtraFields::new(),
            files: PLATFORMS
                .iter()
                .map(|platform| (*platform).into())
                .collect(),
        });
        index.validate("cli").unwrap();
        for platform in ["win-x64", "win-arm64", "linux-x64-musl"] {
            index.supports("3.0.0", platform).unwrap();
            let error = index.supports("2.0.0", platform).unwrap_err().to_string();
            assert_eq!(
                error,
                format!("Release 2.0.0 is unavailable for {platform}.")
            );
        }
        for platform in ["win32-x64", "win32-arm64"] {
            index.supports("2.0.0", platform).unwrap();
            assert!(index.supports("3.0.0", platform).is_err());
            assert!(github::artifact_name("cli", "3.0.0", platform).is_err());
        }
        for platform in ["linux-arm64-musl", "win-ia32", "../../escape"] {
            let mut invalid = index.clone();
            invalid.releases[0].files.push(platform.into());
            assert!(invalid.validate("cli").is_err());
        }
        let duplicate = index.releases[0].files[0].clone();
        index.releases[0].files.push(duplicate);
        assert!(index.validate("cli").is_err());
    }

    #[test]
    fn cached_resolutions_leave_unknown_aliases_unresolved_without_writing() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        for requested in ["latest", "2.1.0-beta"] {
            assert!(
                cached_resolution(&context, "cli", requested)
                    .unwrap()
                    .is_none()
            );
            let error = resolve(&context, "cli", requested, true, false)
                .unwrap_err()
                .to_string();
            assert!(
                error.contains(requested) && error.contains("releases.uapkg.dev"),
                "{error}"
            );
        }
        for requested in ["1.2.3", "2.1.0-beta.1"] {
            let resolution = cached_resolution(&context, "cli", requested)
                .unwrap()
                .unwrap();
            assert_eq!(resolution.requested, requested);
            assert_eq!(resolution.version, requested);
            assert!(resolution.messages.is_empty());
        }
        assert!(replacements(&context, "cli", true).unwrap().is_none());
        assert!(cached_resolution(&context, "unknown", "latest").is_err());
        assert!(cached_resolution(&context, "cli", "^1.2.3").is_err());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[test]
    fn cached_resolutions_use_signed_mappings_without_advancing_tracking() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        published(&context);
        crate::engines::cache_engine_fixture(&context, "1.9.0");
        atomic_json(
            &context.home.join("catalog/cli/resolutions.json"),
            &serde_json::json!({"active":{"latest":"1.9.0","2.1.0-beta":"2.1.0-beta.1"}}),
        )
        .unwrap();
        let snapshot = || {
            fs::read_dir(context.home.join("catalog/cli"))
                .unwrap()
                .map(|entry| {
                    let entry = entry.unwrap();
                    (entry.file_name(), fs::read(entry.path()).unwrap())
                })
                .collect::<BTreeMap<_, _>>()
        };
        let before = snapshot();
        for (requested, expected) in [
            ("latest", "1.9.0"),
            ("2.1.0-beta", "2.1.0-beta.10"),
            ("2.0.0-alpha.1", "2.0.0"),
            ("2.0.0-beta", "2.0.0"),
        ] {
            assert_eq!(
                cached_resolution(&context, "cli", requested)
                    .unwrap()
                    .unwrap()
                    .version,
                expected
            );
        }
        assert_eq!(
            replacements(&context, "cli", true)
                .unwrap()
                .unwrap()
                .replacements["2.0.0-alpha.1"],
            "2.0.0"
        );
        assert_eq!(snapshot(), before);

        fs::remove_file(context.home.join("catalog/cli/index.json.verified.json")).unwrap();
        let before = snapshot();
        for (requested, expected) in [("latest", "1.9.0"), ("2.1.0-beta", "2.1.0-beta.1")] {
            assert_eq!(
                cached_resolution(&context, "cli", requested)
                    .unwrap()
                    .unwrap()
                    .version,
                expected
            );
        }
        assert_eq!(snapshot(), before);
    }

    #[test]
    fn cached_resolutions_reject_invalid_metadata_and_tracking() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        published(&context);
        cached(
            &context,
            "index.json",
            "{}",
            include_str!("../../tools/release/fixtures/index.json.minisig"),
        );
        assert!(cached_resolution(&context, "cli", "latest").is_err());
        fs::write(
            context.home.join("catalog/cli/index.json.verified.json"),
            b"not JSON",
        )
        .unwrap();
        assert!(cached_resolution(&context, "cli", "latest").is_err());

        published(&context);
        cached(
            &context,
            "replacements.json",
            "{}",
            include_str!("../../tools/release/fixtures/replacements.json.minisig"),
        );
        assert!(cached_resolution(&context, "cli", "2.0.0-alpha.1").is_err());
        assert!(replacements(&context, "cli", true).is_err());

        published(&context);
        let tracking = context.home.join("catalog/cli/resolutions.json");
        fs::write(&tracking, b"not JSON").unwrap();
        assert!(cached_resolution(&context, "cli", "latest").is_err());
        atomic_json(
            &tracking,
            &serde_json::json!({"active":{"latest":"invalid"}}),
        )
        .unwrap();
        assert!(cached_resolution(&context, "cli", "latest").is_err());
    }

    #[test]
    fn offline_latest_reads_the_catalog_without_advancing_until_activation() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        cache_moderated_fixture(&context, "cli");
        crate::engines::cache_engine_fixture(&context, "1.6.0");
        activate(
            &context,
            "cli",
            &Resolution {
                requested: "latest".into(),
                version: "1.6.0".into(),
                cli_latest: None,
                messages: vec![],
            },
        )
        .unwrap();
        let ordinary = resolve(&context, "cli", "latest", true, false).unwrap();
        assert_eq!(ordinary.version, "1.6.0");
        assert!(ordinary.messages.is_empty());
        let explicit = resolve(&context, "cli", "latest", true, true).unwrap();
        assert_eq!(explicit.version, "1.7.0");
        assert_eq!(
            resolve(&context, "cli", "latest", true, false)
                .unwrap()
                .version,
            "1.6.0",
            "Selection alone must not activate an uninstalled update"
        );
        crate::engines::cache_engine_fixture(&context, "1.7.0");
        activate(&context, "cli", &explicit).unwrap();
        assert_eq!(
            resolve(&context, "cli", "latest", true, false)
                .unwrap()
                .version,
            "1.7.0"
        );
        fs::remove_file(context.home.join("catalog/cli/index.json.verified.json")).unwrap();
        assert_eq!(
            resolve(&context, "cli", "latest", true, false)
                .unwrap()
                .version,
            "1.7.0"
        );
        let error = resolve(&context, "cli", "latest", true, true).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("requires a verified release index")
        );
    }
    #[test]
    fn previews_follow_published_mappings_without_any_clock_or_absence_inference() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        published(&context);
        let exact = resolve(&context, "cli", "2.1.0-beta.1", true, false).unwrap();
        assert_eq!(exact.version, "2.1.0-beta.1");
        assert!(exact.messages.is_empty());
        assert_eq!(
            resolve(&context, "cli", "2.1.0-beta", true, false)
                .unwrap()
                .version,
            "2.1.0-beta.10"
        );
        let retired = resolve(&context, "cli", "2.0.0-alpha.1", true, false).unwrap();
        assert_eq!(retired.version, "2.0.0");
        assert!(
            matches!(&retired.messages[0], Notice::Info(text) if text.contains("2.0.0-alpha.1 -> 2.0.0"))
        );
        assert!(
            crate::engines::ensure_installed(&context, &retired.version, true).is_err(),
            "Known replacement cannot fall back to an old preview when binary is missing"
        );
        let alias = resolve(&context, "cli", "2.0.0-alpha", true, false).unwrap();
        assert_eq!(alias.version, "2.0.0");
        assert!(!alias.messages.is_empty());
        // Fixture dates remain usable indefinitely: the resolver has no time input.
        for _ in 0..3 {
            assert_eq!(
                resolve(&context, "cli", "2.1.0-beta.1", true, false)
                    .unwrap()
                    .version,
                "2.1.0-beta.1"
            );
        }
        fs::remove_file(
            context
                .home
                .join("catalog/cli/replacements.json.verified.json"),
        )
        .unwrap();
        assert_eq!(
            resolve(&context, "cli", "2.0.0-alpha.1", true, false)
                .unwrap()
                .version,
            "2.0.0-alpha.1"
        );
    }
    #[test]
    fn cached_metadata_tampering_and_cross_base_mapping_fail_closed() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        published(&context);
        cached(
            &context,
            "index.json",
            "{}",
            include_str!("../../tools/release/fixtures/index.json.minisig"),
        );
        assert!(resolve(&context, "cli", "latest", true, false).is_err());
        let mut replacements = Replacements {
            schema_version: 1,
            product: "cli".into(),
            replacements: BTreeMap::from([("2.0.0-alpha.1".into(), "2.1.0".into())]),
            extra_fields: ExtraFields::new(),
        };
        assert!(replacements.validate("cli").is_err());
        replacements.replacements =
            BTreeMap::from([("2.0.0-alpha.1".into(), "2.0.0-beta.2".into())]);
        assert!(replacements.validate("cli").is_err());
        assert!(
            github::checksum(
                format!("{}  ../escape\n", "0".repeat(64)).as_bytes(),
                "../escape"
            )
            .is_err()
        );
        assert!(
            github::checksum(
                format!("{}  file\n{}  file\n", "0".repeat(64), "1".repeat(64)).as_bytes(),
                "file"
            )
            .is_err()
        );
    }

    #[test]
    fn signed_moderation_redirects_exact_and_remembered_latest_and_allows_rollback_activation() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        cache_moderated_fixture(&context, "cli");
        atomic_json(
            &context.home.join("catalog/cli/resolutions.json"),
            &serde_json::json!({"active":{"latest":"1.7.2"}}),
        )
        .unwrap();
        for requested in ["1.7.2", "1.7.1", "latest"] {
            let resolution = resolve(&context, "cli", requested, true, false).unwrap();
            assert_eq!(resolution.version, "1.7.0");
            assert!(
                resolution.messages.iter().any(
                    |notice| matches!(notice, Notice::Warning(text) if text.contains("Reason:"))
                )
            );
        }
        let resolution = resolve(&context, "cli", "latest", true, false).unwrap();
        activate(&context, "cli", &resolution).unwrap();
        assert_eq!(
            active_version(&context, "cli", "latest")
                .unwrap()
                .as_deref(),
            Some("1.7.0")
        );
        assert!(
            activate(
                &context,
                "cli",
                &Resolution {
                    requested: "latest".into(),
                    version: "1.7.2".into(),
                    cli_latest: None,
                    messages: vec![],
                }
            )
            .is_err()
        );
    }

    #[test]
    fn moderation_preserves_channels_uses_numeric_precedence_and_skips_build_ties() {
        let index: Index = serde_json::from_value(serde_json::json!({
            "schemaVersion":1,"product":"cli","aliases":{},"releases":[
                {"version":"2.0.0-beta.11","date":"2026-11-18","files":[],"quarantined":{"at":"2026-11-18T00:00:00Z","reason":"broken"}},
                {"version":"2.0.0-beta.10","date":"2026-11-18","files":["win-x64"]},
                {"version":"2.0.0-beta.9","date":"2026-11-18","files":["win-x64"]},
                {"version":"2.0.0-alpha.99","date":"2026-11-18","files":["win-x64"]},
                {"version":"1.9.0-beta.99","date":"2026-11-18","files":["win-x64"]},
                {"version":"2.0.0","date":"2026-11-18","files":["win-x64"],"yanked":{"at":"2026-11-18T00:00:00Z","reason":"broken"}},
                {"version":"2.0.0+healthy-build","date":"2026-11-18","files":["win-x64"]},
                {"version":"1.8.0+build.2","date":"2026-11-18","files":["win-x64"]},
                {"version":"1.8.0+build.1","date":"2026-11-18","files":["win-x64"]},
                {"version":"1.9.0","date":"2026-11-18","files":["linux-x64"]}
            ]})).unwrap();
        index.validate("cli").unwrap();
        assert_eq!(
            index.resolve_release("2.0.0-beta.11", "win-x64").unwrap().0,
            "2.0.0-beta.10"
        );
        assert_eq!(
            index.resolve_release("2.0.0", "win-x64").unwrap().0,
            "1.8.0+build.1"
        );
        assert!(index.resolve_release("2.0.0-beta.11", "linux-x64").is_err());
        let mut empty = index.clone();
        empty
            .releases
            .retain(|release| release.version == "2.0.0" || release.version.starts_with("2.0.0+"));
        assert!(empty.resolve_release("2.0.0", "win-x64").is_err());
    }

    #[test]
    fn status_serialization_omits_nulls_and_notices_strip_control_characters() {
        let release: Release = serde_json::from_value(serde_json::json!({"version":"1.0.0","date":"2026-11-18","files":["win-x64"],"yanked":null,"quarantined":null})).unwrap();
        let value = serde_json::to_value(&release).unwrap();
        assert!(value.get("yanked").is_none() && value.get("quarantined").is_none());
        let status = ReleaseStatus {
            at: "2026-11-18T00:00:00Z".into(),
            reason: format!("bad\n\u{1b}[31m{}", "x".repeat(3000)),
            extra_fields: ExtraFields::new(),
        };
        let reason = status.display_reason();
        assert_eq!(reason.chars().count(), 500);
        assert!(!reason.chars().any(char::is_control));
    }

    #[test]
    fn additive_catalog_fields_round_trip_without_changing_moderation_or_replacements() {
        let document = serde_json::json!({
            "schemaVersion":1,"product":"cli","aliases":{"latest":"1.7.0"},
            "futureIndex":{"nested":[null,true,7,{"keep":"value"}]},
            "releases":[
                {"version":"1.7.2","date":"2026-11-18","files":[],"futureRelease":["preserved"],
                 "quarantined":{"at":"2026-11-18T12:00:00Z","reason":"broken","futureStatus":{"incident":123}}},
                {"version":"1.7.1","date":"2026-11-18","files":["win-x64"],
                 "yanked":{"at":"2026-11-18T12:00:00Z","reason":"broken","futureStatus":false}},
                {"version":"1.7.0","date":"2026-11-18","files":["win-x64"],"futureRelease":null}
            ]
        });
        let index: Index = serde_json::from_value(document.clone()).unwrap();
        index.validate("cli").unwrap();
        assert_eq!(
            index.resolve_release("1.7.2", "win-x64").unwrap().0,
            "1.7.0"
        );
        assert_eq!(serde_json::to_value(&index).unwrap(), document);

        let document = serde_json::json!({
            "schemaVersion":1,"product":"cli","replacements":{"2.0.0-alpha.1":"2.0.0"},
            "futureReplacementPolicy":{"retained":[1,2,3]}
        });
        let replacements: Replacements = serde_json::from_value(document.clone()).unwrap();
        replacements.validate("cli").unwrap();
        assert_eq!(replacements.replacements["2.0.0-alpha.1"], "2.0.0");
        assert_eq!(serde_json::to_value(replacements).unwrap(), document);
    }

    #[test]
    fn additive_fields_do_not_relax_required_catalog_fields_or_known_validation() {
        let valid = serde_json::json!({
            "schemaVersion":1,"product":"cli","aliases":{},"future":true,
            "releases":[{"version":"1.7.2","date":"2026-11-18","files":[],
                "quarantined":{"at":"2026-11-18T12:00:00Z","reason":"broken","future":[]}}]
        });
        let invalid = |value: serde_json::Value| {
            assert!(
                serde_json::from_value::<Index>(value.clone())
                    .map_err(anyhow::Error::from)
                    .and_then(|index| index.validate("cli"))
                    .is_err(),
                "{value}"
            );
        };
        for key in ["schemaVersion", "product", "aliases", "releases"] {
            let mut value = valid.clone();
            value.as_object_mut().unwrap().remove(key);
            invalid(value);
            let mut value = valid.clone();
            value[key] = serde_json::json!(false);
            invalid(value);
        }
        for key in ["version", "files"] {
            let mut value = valid.clone();
            value["releases"][0].as_object_mut().unwrap().remove(key);
            invalid(value);
            let mut value = valid.clone();
            value["releases"][0][key] = serde_json::json!(false);
            invalid(value);
        }
        let mut value = valid.clone();
        value["releases"][0]["date"] = serde_json::json!(false);
        invalid(value);
        for key in ["at", "reason"] {
            let mut value = valid.clone();
            value["releases"][0]["quarantined"]
                .as_object_mut()
                .unwrap()
                .remove(key);
            invalid(value);
            let mut value = valid.clone();
            value["releases"][0]["quarantined"][key] = serde_json::json!(false);
            invalid(value);
        }
        for (key, replacement) in [
            ("schemaVersion", serde_json::json!(2)),
            ("product", serde_json::json!("launcher")),
        ] {
            let mut value = valid.clone();
            value[key] = replacement;
            invalid(value);
        }
        let mut value = valid.clone();
        value["releases"][0]["quarantined"]["reason"] = serde_json::json!(" ");
        invalid(value);
        let mut value = valid.clone();
        value["releases"][0]["files"] = serde_json::json!(["win-x64"]);
        invalid(value);
        let mut value = valid;
        value["aliases"]["latest"] = serde_json::json!("1.7.2");
        invalid(value);

        let valid =
            serde_json::json!({"schemaVersion":1,"product":"cli","replacements":{},"future":true});
        for key in ["schemaVersion", "product", "replacements"] {
            let mut value = valid.clone();
            value.as_object_mut().unwrap().remove(key);
            assert!(serde_json::from_value::<Replacements>(value).is_err());
            let mut value = valid.clone();
            value[key] = serde_json::json!(false);
            assert!(serde_json::from_value::<Replacements>(value).is_err());
        }
    }

    #[test]
    fn resolution_writeback_preserves_unknown_fields_and_other_selectors() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        let path = context.home.join("catalog/cli/resolutions.json");
        let future = serde_json::json!({"nested":[null, {"preserve":true}]});
        atomic_json(
            &path,
            &serde_json::json!({
                "active":{"latest":"1.0.0","2.1.0-beta":"2.1.0-beta.2"}, "future":future
            }),
        )
        .unwrap();
        activate(
            &context,
            "cli",
            &Resolution {
                requested: "latest".into(),
                version: "2.0.0".into(),
                cli_latest: None,
                messages: vec![],
            },
        )
        .unwrap();
        let state: serde_json::Value = read_json(&path).unwrap();
        assert_eq!(state["future"], future);
        assert_eq!(
            state["active"],
            serde_json::json!({"latest":"2.0.0","2.1.0-beta":"2.1.0-beta.2"})
        );

        atomic_json(
            &path,
            &serde_json::json!({"active":{"latest":false},"future":future}),
        )
        .unwrap();
        let before = fs::read(&path).unwrap();
        assert!(
            activate(
                &context,
                "cli",
                &Resolution {
                    requested: "latest".into(),
                    version: "2.0.0".into(),
                    cli_latest: None,
                    messages: vec![],
                }
            )
            .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn tracking_writeback_preserves_extras_and_replaces_known_fields_even_after_corruption() {
        let directory = tempfile::tempdir().unwrap();
        let context = context(directory.path());
        let path = context.home.join("catalog/launcher/tracking.json");
        let future = serde_json::json!({"nested":[false,null,"keep"]});
        atomic_json(
            &path,
            &serde_json::json!({"selector":"1.0.0","version":"1.0.0","future":future}),
        )
        .unwrap();
        for requested in ["latest", "2.0.0"] {
            activate(
                &context,
                "launcher",
                &Resolution {
                    requested: requested.into(),
                    version: "2.0.0".into(),
                    cli_latest: None,
                    messages: vec![],
                },
            )
            .unwrap();
            let tracking: Tracking = read_json(&path).unwrap();
            assert_eq!(tracking.selector, requested);
            assert_eq!(tracking.version, "2.0.0");
            assert_eq!(tracking.extra_fields["future"], future);
        }
        atomic_json(
            &path,
            &serde_json::json!({"selector":false,"version":[],"future":future}),
        )
        .unwrap();
        assert!(read_json::<Tracking>(&path).is_err());
        activate(
            &context,
            "launcher",
            &Resolution {
                requested: "2.0.0".into(),
                version: "2.0.0".into(),
                cli_latest: None,
                messages: vec![],
            },
        )
        .unwrap();
        assert_eq!(
            read_json::<Tracking>(&path).unwrap().extra_fields["future"],
            future
        );
        fs::write(&path, b"malformed JSON").unwrap();
        activate(
            &context,
            "launcher",
            &Resolution {
                requested: "2.0.0".into(),
                version: "2.0.0".into(),
                cli_latest: None,
                messages: vec![],
            },
        )
        .unwrap();
        assert_eq!(read_json::<Tracking>(&path).unwrap().version, "2.0.0");

        for value in [
            serde_json::json!({"selector":"latest","future":true}),
            serde_json::json!({"version":"2.0.0","future":true}),
        ] {
            assert!(serde_json::from_value::<Tracking>(value).is_err());
        }
    }
}

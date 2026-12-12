use super::{CliLatest, Index, Lookup, Resolution, active_version, index_with_transfer};
use crate::{
    engines,
    model::platform,
    notices::Notice,
    release_age::{self, MinimumReleaseAge},
    storage::ContextPaths,
    transfer::Transfer,
};
use anyhow::Result;
use jiff::Timestamp;

pub(super) fn lookup(
    context: &ContextPaths,
    published: Option<Index>,
    offline: bool,
    fresh: bool,
    minimum_age: MinimumReleaseAge,
    transfer: Transfer,
) -> Result<Lookup> {
    let active = active_version(context, "cli", "latest")?;
    if !fresh
        && let Some(version) = &active
        && published
            .as_ref()
            .is_none_or(|index| index.ensure_runnable(version).is_ok())
        && engines::installed(context, version)?.is_some()
    {
        return Ok(Lookup::Resolved(Resolution {
            requested: "latest".into(),
            version: version.clone(),
            messages: vec![],
            cli_latest: Some(CliLatest::Active),
        }));
    }
    let published = match published {
        None if !offline => index_with_transfer(context, "cli", false, transfer)?,
        cached => cached,
    };
    let Some(index) = published else {
        return Ok(Lookup::Unavailable(
            "Selecting CLI latest requires a verified release index. Connect to releases.uapkg.dev or request an exact cached CLI version.".into()
        ));
    };
    Ok(select(
        &index,
        active,
        platform()?,
        minimum_age,
        release_age::now(),
    ))
}

fn select(
    index: &Index,
    active: Option<String>,
    platform: &str,
    age: MinimumReleaseAge,
    now: Option<Timestamp>,
) -> Lookup {
    let Some(target) = index
        .aliases
        .get("latest")
        .and_then(|target| index.release(target))
    else {
        return Lookup::Unavailable(
            "The verified CLI release index has no published latest. Request an exact CLI version."
                .into(),
        );
    };
    let latest_supported = if target.files.iter().any(|file| file == platform) {
        target
    } else if let Some(release) =
        release_age::eligible_candidate(index, "latest", platform, MinimumReleaseAge::ZERO, now)
            .and_then(|version| index.release(version))
    {
        release
    } else {
        return Lookup::Unavailable(format!(
            "Published CLI latest is {}. No stable CLI release in this channel is available for {platform}.",
            target.version
        ));
    };
    let version = release_age::eligible_candidate(index, "latest", platform, age, now);
    let mut reason = Vec::new();
    if latest_supported.version != target.version {
        reason.push(format!(
            "CLI {} is unavailable for {platform}.",
            target.version
        ));
    }
    if version != Some(&latest_supported.version) {
        let published = &latest_supported.version;
        let eligibility = match age.eligible_at(&latest_supported.date) {
            Some(time) => format!("CLI {published} becomes eligible at {time}"),
            None => format!("CLI {published} has no verifiable eligibility date"),
        };
        reason.push(format!("{eligibility} under the current minimum release age. Use --min-release-age=0 to override the cooldown for this command."));
    }
    let Some(version) = version else {
        return Lookup::Unavailable(format!(
            "Published CLI latest is {}. No stable CLI release for {platform} meets the minimum release age. {}",
            target.version,
            reason.join(" ")
        ));
    };

    let mut messages = Vec::new();
    if let Some(old) = active.as_deref()
        && let Some((kind, status)) = index.release(old).and_then(|release| release.unavailable())
    {
        messages.push(Notice::Warning(format!(
            "The active CLI release is {kind}: {old} -> {version}. Reason: {}",
            status.display_reason()
        )));
    }
    if !reason.is_empty() {
        messages.push(Notice::Selection(format!(
            "CLI latest selected {version} (published latest: {}). {}",
            target.version,
            reason.join(" ")
        )));
    }
    Lookup::Resolved(Resolution {
        requested: "latest".into(),
        version: version.to_owned(),
        messages,
        cli_latest: Some(CliLatest::Selected { previous: active }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        catalog,
        storage::{ContextPaths, atomic_json},
    };

    fn releases() -> Index {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "product": "cli", "aliases": {"latest": "1.9.5"},
            "releases": [
                {"version": "1.9.5", "date": "2026-12-08T05:48:46Z", "files": ["win-x64"]},
                {"version": "1.9.4", "date": "2026-12-01", "files": ["win-x64"]}
            ]
        }))
        .unwrap()
    }

    #[test]
    fn same_index_selects_and_explains_a_different_version_until_its_eligibility_time() {
        let index = releases();
        let choose = |now: &str| {
            select(
                &index,
                None,
                "win-x64",
                MinimumReleaseAge::parse("3d"),
                Some(now.parse().unwrap()),
            )
            .required()
            .unwrap()
        };
        let before = choose("2026-12-11T05:48:45Z");
        assert_eq!(before.version, "1.9.4");
        assert!(matches!(&before.messages[..], [Notice::Selection(text)]
            if text.contains("1.9.4") && text.contains("published latest: 1.9.5")
                && text.contains("2026-12-11T05:48:46Z") && text.contains("--min-release-age=0")));
        let after = choose("2026-12-11T05:48:46Z");
        assert_eq!(after.version, "1.9.5");
        assert!(after.messages.is_empty());
    }

    #[test]
    fn an_unavailable_platform_is_distinguished_from_a_release_age_holdback() {
        let mut index = releases();
        index.releases[0].files = vec!["linux-x64".into()];
        let now = Some("2026-12-10T12:00:00Z".parse().unwrap());
        let age = MinimumReleaseAge::parse("3d");
        let win = select(&index, None, "win-x64", age, now)
            .required()
            .unwrap();
        assert_eq!(win.version, "1.9.4");
        assert!(
            matches!(&win.messages[..], [Notice::Selection(text)] if text.contains("unavailable for win-x64") && !text.contains("cooldown"))
        );
        let linux = select(&index, None, "linux-x64", age, now)
            .required()
            .unwrap_err()
            .to_string();
        assert!(
            linux.contains("No stable CLI release for linux-x64 meets the minimum release age")
        );
        assert!(linux.contains("--min-release-age=0"));
        let mac = select(&index, None, "darwin-arm64", age, now)
            .required()
            .unwrap_err()
            .to_string();
        assert!(mac.contains("available for darwin-arm64") && !mac.contains("cooldown"));
    }

    #[test]
    fn fresh_selection_can_replace_only_the_newer_activation_it_observed() {
        let temp = tempfile::tempdir().unwrap();
        let context = ContextPaths {
            home: temp.path().to_owned(),
            executable: temp.path().join("uapkg"),
            receipt: None,
        };
        let index = releases();
        let path = context.home.join("catalog/cli/resolutions.json");
        let previous = serde_json::json!({"active":{"latest":"1.9.5"}});
        atomic_json(&path, &previous).unwrap();
        let choose = || {
            select(
                &index,
                active_version(&context, "cli", "latest").unwrap(),
                "win-x64",
                MinimumReleaseAge::parse("3d"),
                Some("2026-12-10T12:00:00Z".parse().unwrap()),
            )
            .required()
            .unwrap()
        };
        let resolution = choose();
        assert_eq!(resolution.version, "1.9.4");
        assert_eq!(
            active_version(&context, "cli", "latest")
                .unwrap()
                .as_deref(),
            Some("1.9.5")
        );
        catalog::activate(&context, "cli", &resolution).unwrap();
        assert_eq!(
            active_version(&context, "cli", "latest")
                .unwrap()
                .as_deref(),
            Some("1.9.4")
        );

        atomic_json(&path, &previous).unwrap();
        let delayed = choose();
        atomic_json(&path, &serde_json::json!({"active":{"latest":"1.9.6"}})).unwrap();
        catalog::activate(&context, "cli", &delayed).unwrap();
        assert_eq!(
            active_version(&context, "cli", "latest")
                .unwrap()
                .as_deref(),
            Some("1.9.6")
        );
    }
}

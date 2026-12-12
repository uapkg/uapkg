//! Release-age selection for CLI `latest` and automatic updates.
use crate::catalog::{Index, Selector, selector};
use anyhow::{Result, ensure};
use jiff::{SignedDuration, Timestamp};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MinimumReleaseAge {
    Finite(SignedDuration),
    BeyondTimestampRange,
}

impl MinimumReleaseAge {
    pub(crate) const ZERO: Self = Self::Finite(SignedDuration::ZERO);

    pub(crate) fn from_override(value: &str) -> Result<Self> {
        let valid = crate::storage::config_resolver()?.accepts_value(
            "launcher.autoUpdate.minimumReleaseAge",
            &serde_json::Value::String(value.into()),
        );
        ensure!(
            valid,
            "--min-release-age expects 0 or a duration such as 1d12h, using w, d, h, m, s in descending order."
        );
        let parsed = Self::parse(value);
        // The package resolver represents whole milliseconds in a JavaScript number.
        const MAX_SAFE_MILLISECONDS: i128 = (1 << 53) - 1;
        ensure!(
            matches!(parsed, Self::Finite(duration) if duration.as_millis() <= MAX_SAFE_MILLISECONDS),
            "--min-release-age is too large. Use a shorter duration."
        );
        Ok(parsed)
    }

    /// Both config and command-line input have passed the compact-duration schema.
    pub(crate) fn parse(value: &str) -> Self {
        if value == "0" {
            return Self::ZERO;
        }
        let seconds = value
            .split_inclusive(|c: char| c.is_ascii_alphabetic())
            .try_fold(0i64, |total, component| {
                let (number, unit) = component.split_at(component.len() - 1);
                let scale = match unit {
                    "w" => 7 * 86_400,
                    "d" => 86_400,
                    "h" => 3_600,
                    "m" => 60,
                    "s" => 1,
                    _ => return None,
                };
                total.checked_add(number.parse::<i64>().ok()?.checked_mul(scale)?)
            });
        seconds
            .map(|seconds| Self::Finite(SignedDuration::from_secs(seconds)))
            .unwrap_or(Self::BeyondTimestampRange)
    }

    pub(crate) fn eligible(self, date: &str, now: Option<Timestamp>) -> bool {
        self == Self::ZERO
            || now
                .zip(self.eligible_at(date))
                .is_some_and(|(now, threshold)| now >= threshold)
    }

    pub(crate) fn eligible_at(self, date: &str) -> Option<Timestamp> {
        let Self::Finite(age) = self else { return None };
        publication_time(date)?.checked_add(age).ok()
    }
}

pub(crate) fn now() -> Option<Timestamp> {
    Timestamp::try_from(std::time::SystemTime::now()).ok()
}

/// Readers accept the timestamp contract and historical UTC calendar dates.
/// A missing or malformed timestamp cannot satisfy a positive minimum age.
pub(crate) fn publication_time(value: &str) -> Option<Timestamp> {
    let bytes = value.as_bytes();
    if bytes.len() < 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes[..10]
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 4 | 7) || b.is_ascii_digit())
    {
        return None;
    }
    if bytes.len() == 10 {
        return format!("{value}T00:00:00Z").parse().ok();
    }
    if bytes.len() < 20
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || !bytes[11..19]
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 2 | 5) || b.is_ascii_digit())
        || &bytes[17..19] >= b"60".as_slice()
    {
        return None;
    }
    let mut offset = 19;
    if bytes[offset] == b'.' {
        offset += 1;
        let start = offset;
        while offset < bytes.len() && bytes[offset].is_ascii_digit() {
            offset += 1;
        }
        if !(1..=9).contains(&(offset - start)) {
            return None;
        }
    }
    let suffix = &bytes[offset..];
    if suffix != b"Z"
        && !(suffix.len() == 6
            && matches!(suffix[0], b'+' | b'-')
            && suffix[3] == b':'
            && [1, 2, 4, 5].iter().all(|&i| suffix[i].is_ascii_digit())
            && &suffix[1..3] < b"24".as_slice()
            && &suffix[4..6] < b"60".as_slice())
    {
        return None;
    }
    value.parse().ok()
}

pub(crate) fn eligible_candidate<'a>(
    index: &'a Index,
    requested: &str,
    platform: &str,
    minimum_age: MinimumReleaseAge,
    now: Option<Timestamp>,
) -> Option<&'a str> {
    let channel = selector(requested).ok()?;
    let target = semver::Version::parse(index.aliases.get(requested)?).ok()?;
    index
        .releases
        .iter()
        .filter_map(|release| {
            if release.unavailable().is_some()
                || !release.files.iter().any(|file| file == platform)
                || !minimum_age.eligible(&release.date, now)
            {
                return None;
            }
            let version = semver::Version::parse(&release.version).ok()?;
            let matches_channel = match &channel {
                Selector::Latest => version.pre.is_empty(),
                Selector::Preview { base, stage } => {
                    format!("{}.{}.{}", version.major, version.minor, version.patch) == *base
                        && (version.pre.as_str().starts_with(&format!("{stage}."))
                            || (version.pre.is_empty() && target.pre.is_empty()))
                }
                Selector::Exact => false,
            };
            (matches_channel && !version.cmp_precedence(&target).is_gt())
                .then_some((version, release))
        })
        .max_by(|(left, a), (right, b)| {
            left.cmp_precedence(right)
                .then_with(|| (left == &target).cmp(&(right == &target)))
                .then_with(|| a.version.cmp(&b.version))
        })
        .map(|(_, release)| release.version.as_str())
}

pub(crate) fn automatic_candidate<'a>(
    index: &'a Index,
    requested: &str,
    current: &str,
    platform: &str,
    minimum_age: MinimumReleaseAge,
    now: Option<Timestamp>,
) -> Option<&'a str> {
    let next = eligible_candidate(index, requested, platform, minimum_age, now)?;
    let version = semver::Version::parse(next).ok()?;
    let current = semver::Version::parse(current).ok()?;
    version.cmp_precedence(&current).is_gt().then_some(next)
}

#[cfg(test)]
mod tests;

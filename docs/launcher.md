# Installing and managing UAPKG

`uapkg` is a native launcher. It selects and starts the TypeScript CLI; package
operations and authentication remain in the CLI.

## Install

Open [Install uapkg](https://setup.uapkg.dev/) to download the Windows installer
for x64 or ARM64. On macOS and Linux, run:

```sh
curl --proto '=https' --tlsv1.2 -sSfL https://sh.uapkg.dev | sh
```

Setup installs the launcher in `~/.uapkg/bin` and verifies and installs the default CLI.
It appends the install directory to PATH if it is missing. If another `uapkg` takes
precedence on your current PATH, setup shows its path and the installed launcher's path.
If setup updates PATH, open a new terminal and run `uapkg --version`. Use
`uapkg --offline --version` outside a pinned project to verify the default CLI is ready to use offline.

Choose the defaults or customize the installation interactively. If your default CLI
is pinned, the setup summary identifies the source, such as a configuration file or
`--cli-version`. When available, the preview also shows the published `latest`
for comparison and identifies cached release information. Each online setup
checks the signed release index. If the global selector is `latest`, setup
selects the newest stable CLI for this platform that meets the global minimum
release age, even when automatic CLI updates are disabled. Rerunning setup can
therefore select a newer release as it ages into eligibility. For unattended
use, pass `--yes` directly to the Windows executable or after `sh -s --` on Unix.
`--install-dir <directory>` changes the executable directory independently of the
profile. `--cli-version <selector>` sets the global CLI selection, and
`--no-modify-path` skips persistent PATH changes. Use `--adopt` only to transfer
ownership of an authenticated manual standalone launcher. For an older manual
binary, take its candidate version from the original release archive and supply
`--adopt --adopt-version <exact-launcher-version>`. Setup verifies the binary
against that signed release. Use the original manager for package-managed installations.

Run `uapkg launcher repair` to repair a managed installation, or rerun the
installer for the same directory when the launcher is missing. Run
`uapkg launcher uninstall` to remove the managed launcher and its recorded
environment changes. Uninstall retains configuration, CLI caches, and credentials.
To remove credentials too, sign out of each registry with `uapkg logout` or
`uapkg logout --registry <alias>` before uninstalling. See the
[installation guide](https://docs.uapkg.dev/install/) for explicit Linux
platform selection and optional data cleanup.

### Manual installation

Choose a launcher version from [UAPKG releases](https://releases.uapkg.dev/launcher/).
Download `uapkg-launcher-<version>-<platform>.tar.gz` and the accompanying
`SHASUMS256.txt` and `SHASUMS256.txt.minisig`. Verify the checksum signature with
[the artifact signing key](release-signing.pub), then verify the archive's SHA-256.
For example, `minisign -Vm SHASUMS256.txt -p release-signing.pub` verifies the
checksum list. The site redirects artifact downloads to GitHub Releases.

Supported platforms are `win-x64`, `win-arm64`, `darwin-x64`, `darwin-arm64`,
`linux-x64`, `linux-arm64`, and `linux-x64-musl`. Unsuffixed Linux targets require
glibc; Alpine x64 uses the musl target. ARM64 musl is not supported. See
[platform support](platform-support.md) for runtime requirements.
Extract the launcher into a user-writable directory and add that directory to
`PATH`. Then choose the initial CLI:

```sh
uapkg version default latest
```

Launcher and CLI archives are separate. Each CLI archive includes its runtime;
Node.js, npm, and Rust are not required on the user's machine. The launcher
installs the CLI in `~/.uapkg/engines/<version>/<platform>/`.

The `@uapkg/cli` npm package requires Node.js 26.14.0 or later and npm 11.12.1
or later. It has no `bin` registration. The standalone CLI bundles its own
runtime and works without a system Node.js installation.

## Select a CLI

A game's `uapkg.json` can select a CLI version:

```json
{
  "name": "my-game",
  "version": "0.1.0",
  "kind": "project",
  "uapkgVersion": "1.6.0"
}
```

Selectors accept exact stable versions, exact numbered alpha/beta versions,
`latest`, and a base-scoped alias such as `2.0.0-alpha` or `2.0.0-beta`.
Ranges, `v` prefixes, and unscoped `alpha`/`beta` are unsupported.
`uapkg init` records the executing exact CLI version for new game projects.

The launcher searches upward for the nearest game project, skipping plugin
manifests. An unpinned project uses the resolved configuration default. One CLI handles the
complete dependency graph; dependency manifests do not select another CLI.

| Command                                  | CLI selection                                             |
| ---------------------------------------- | --------------------------------------------------------- |
| `login`, `logout`, `whoami`              | Resolved configuration default                            |
| Other CLI commands                       | Nearest project selector, otherwise configuration default |
| `--cli-version <selector>`               | Explicit override                                         |
| `launcher`, `version`, `launcher-update` | Handled by the launcher                                   |

The launcher resolves the selected CLI and installs it for the current platform
when it is missing, unless `--offline` or `UAPKG_OFFLINE=1` prohibits downloads.
This applies to configuration defaults, project pins, and explicit overrides. A failed
installation does not substitute another installed version or change the default
or project pin.

```sh
uapkg version install 1.6.0
uapkg version install latest
uapkg launcher setup --min-release-age=0
uapkg version default latest
uapkg version current
uapkg version list
uapkg version list available
uapkg install --cli-version 2.0.0-alpha
uapkg install --offline
```

Launcher options can appear before or after the command. Both
`--min-release-age 12h` and `--min-release-age=12h` work, as does
`--cli-version=value`. A standalone `--` ends launcher option parsing and preserves all
following arguments. `uapkg --version` reports the CLI version;
`uapkg launcher --version` reports the launcher version.
`uapkg launcher --platform` reports its compiled distribution identifier.
`uapkg launcher --license` prints the launcher's embedded CycloneDX JSON,
including Cargo dependencies and their declared licenses. It works offline
before any CLI is installed.
`uapkg version current` reports the project-scoped selection, including an
explicit override, without installing it.

`version default` installs the selected CLI and delegates the configuration
write to that CLI. The global configuration preserves the requested selector:

```json
{
  "launcher": {
    "defaultCliVersion": "latest"
  }
}
```

The launcher resolves configuration in the same order as `@uapkg/config`: built-in
defaults, `~/.uapkg/config.json`, intermediary `.uapkg/config.json` files from the
nearest manifest directory toward the working directory, and the working
directory's `.uapkg/config.json`. Later valid values override earlier ones. Without
an ancestor manifest, only the working directory's local config is considered.
All `launcher` settings support these layers. The built-in CLI default is
`latest`; installation receipts do not supply a release CLI fallback.

`version default` continues to read and write the global default. Use
`uapkg config set launcher.defaultCliVersion <selector>` to set a local default
inside a project, or add `--global` to edit global configuration. Project
`uapkgVersion` pins and `--cli-version` overrides still take precedence.
`--global` on a CLI configuration command controls configuration scope, not
version selection.

Invalid config values are ignored individually, preserving valid siblings and
earlier valid values. Warnings identify the file, scope, property, expected and
received types, and the retained value's source. Unreadable or malformed config
files warn and contribute no values. Configuration is read-only in the launcher;
all `uapkg config` commands continue to run in the TypeScript CLI. Manifest
validation and project version pins retain their existing behavior.

The global selector, published releases, and activated versions are recorded separately.

| File under `~/.uapkg`                  | What it records                                                                                                                  |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `config.json`                          | The requested selector, such as `latest`.                                                                                        |
| `catalog/cli/index.json.verified.json` | The signed copy of the published `index.json`, including release dates and the stable release labeled `latest` by the publisher. |
| `catalog/cli/resolutions.json`         | The exact version last activated for each tracked selector after a successful install.                                           |

A regular command can use the healthy CLI already activated for the default
between automatic update checks. Setup with `latest` and explicit CLI `latest` requests
resolve against the index and the minimum release age each time. For example,
if `1.9.5` was published today and `1.9.4` is the newest stable release at
least three days old, a three-day cooldown selects `1.9.4`. Once `1.9.5`
reaches three days of age, the same setup command can select it. If you
lengthen the cooldown, a fresh `latest` request can select an earlier version
even when a newer CLI was already installed.

## List CLI versions

`uapkg version list` shows locally installed CLI versions for the current
platform. Selected versions appear first, in the order `global default`,
`config default` when a local or intermediary config supplies one, `project pin`,
then `cli override`. Each configured role appears once; roles
that select the same version share one row. Unset roles are omitted.

```text
1.7.0 (global default, installed)
1.7.2 (project pin, not installed) (used as alias `latest`)
1.6.0 (cli override, installed)

1.7.1
1.6.1

To see the list of available versions, run `uapkg version list available`.
```

Only selected versions show `installed` or `not installed`. The remaining rows
are installed versions, sorted by SemVer from newest to oldest. Source and
platform columns are omitted. Use `--cli-version <selector>` with `version list`
to include that override in the listing.

This listing does not contact the release site or install anything. Alias notes
identify selections made through an alias rather than an exact version. Aliases
resolve from cached metadata and remembered resolutions; an alias that cannot
be resolved locally remains visible as unresolved, for example
`latest (global default, unresolved)`. When roles share one version, alias notes
identify the role that uses each alias:

```text
1.7.2 (global default, project pin, installed) (project pin uses alias `latest`)
```

`uapkg version list available` shows up to 15 highest CLI versions available for
the current platform from the verified release index, sorted by SemVer from
newest to oldest. It includes prereleases, excludes versions with published
replacement mappings, and shows the published aliases associated with each
listed version. The `latest` label in this listing can identify a release that
is still inside the cooldown.
It does not show installation status or selection roles.

```text
2.0.0-alpha.2
2.0.0-alpha.1
1.9.0 (alias `latest`)
1.8.9
1.7.0
```

When more than 15 versions qualify, the listing ends with:

```text
This is a partial list. For the complete list, visit https://releases.uapkg.dev/cli
```

The available list refreshes signed release metadata when online. With
`--offline`, it uses verified cached metadata and fails if the required metadata
is unavailable. Neither listing downloads CLI binaries or changes version
selections.

## Preview versions

`2.0.0-alpha` follows the published alpha alias for that base version, and
`2.0.0-beta` follows its beta alias. Exact previews such as `2.0.0-alpha.1` remain
exact until the release site publishes a signed replacement mapping. A replacement
can only select the stable version of the same base, such as `2.0.0`.

The launcher never infers promotion from a missing release, a 404, or elapsed time.
It uses the release site's published policy. A retired-preview notice displays
both the requested and resolved version. See [Launcher and CLI updates](#launcher-and-cli-updates)
for where update and preview promotion notices appear. Project manifests keep their original pins.

## Offline execution and recovery

`--offline` (or `UAPKG_OFFLINE=1`) prohibits launcher network requests. The
launcher forwards this setting to lifecycle Node selection and provisioning.
An explicitly selected Node runtime needs a verified cached distribution.
Installed exact stable CLIs run locally. A fresh selection of CLI `latest` uses
the verified cached index and the same release-age rules as online selection.
If the index is missing or no version qualifies, use an exact installed version
or reconnect to obtain current metadata. Preview selection can use cached
metadata and remembered resolutions when the site is unavailable. Metadata does
not expire because a local clock crosses a retirement deadline. If known metadata
requires a replacement that is not installed, the launcher fails instead of
running the retired or flagged release. Known yank and quarantine statuses also
apply to exact pins and installed caches. Install required versions before
disconnecting.

The launcher verifies `index.json` and `replacements.json` with its embedded
catalog key. It verifies each archive against `SHASUMS256.txt`, signed with a
separate artifact key. Content-Length is optional and is not integrity evidence.
Downloads and extraction have size bounds. Installation uses staging, per-version
locks, and atomic activation; interrupted downloads leave existing versions intact.

Launcher JSON readers accept additional fields while requiring valid known fields.
Unknown fields are preserved when existing local records are updated, including
selector tracking and cached metadata envelopes. Signed metadata payloads are
stored unchanged. Unsupported schema versions, unsupported known values, invalid
paths and failed integrity checks still cause errors. This additive compatibility
does not change already-published launchers through `0.3.4`.

A damaged cache error identifies the version directory to remove and reinstall.
Do not delete the whole profile: it also contains configuration and credentials.

## Launcher and CLI updates

```sh
uapkg launcher-update
uapkg launcher-update 0.3.2
uapkg launcher-update 0.3.0-beta
uapkg version install latest
```

An eligible command checks for launcher and CLI updates when their 24-hour
intervals are due. If the launcher replaces itself, it restarts the original
command. When that invocation has already claimed the CLI check, the CLI upgrade
can wait until the next interval. If an optional update fails, the launcher can
continue with a healthy installed version.

Commands such as `uapkg --version`, `uapkg list --json`, and
`uapkg install --frozen` skip optional updates and routine notices. They leave
the next eligible command free to check immediately if an update check is due.
The launcher and CLI share the [command and option rules](../packages/uapkg/src/cli/update-policy.json).

Ordinary online commands check for updates and write progress to stdout,
including in CI and when stdout is piped or redirected. For example, a captured
`uapkg list` can include update messages. Use `uapkg list --json` when a script
needs the command's structured output.

Both products share a **60-second network budget** for optional updates during
an invocation. Each request also has a deadline. A slow transfer that keeps
delivering bytes still reaches its deadline.

| Network stage                   | Automatic update       | Explicit update or required install |
| ------------------------------- | ---------------------- | ----------------------------------- |
| Release index and its signature | 3 seconds per request  | 10 seconds per request              |
| Checksums and their signature   | 10 seconds per request | 10 seconds per request              |
| Launcher archive                | 15 seconds             | 2 minutes                           |
| CLI archive                     | 45 seconds             | 10 minutes                          |

An automatic check prints progress if fetching a signed index or the signed
checksums takes 2 seconds. Archive downloads are announced immediately. On a
successful update, the launcher reports the old and new versions. If the index
check times out, the launcher proceeds using verified cached release information.
If a newer version was confirmed and its download times out, the launcher
reports the timeout and continues with the healthy installed version.

Explicit installs announce their network stages immediately. Downloading a
missing CLI selected by `--cli-version` or a project pin uses the longer install
deadlines. If the requested CLI cannot be installed, the command reports an
error. Exempt commands keep their output free of routine progress even when they
need to install a selected CLI.

The launcher can still fetch a missing required CLI and refresh signed release
statuses for both products to enforce yanks and quarantines. Offline runs use
verified cached metadata. Development bindings and identity-only launcher probes
skip published-release checks.

Yanked and quarantined versions are excluded from execution and resolution.
If the active CLI for `latest` is flagged, the launcher reevaluates `latest`
under the minimum release age. A flagged exact stable CLI falls back to the
greatest lower healthy stable available for the platform. A flagged preview
falls back within its base version and alpha/beta
stage, after applying existing preview-retirement mappings. Configured selectors
and project pins are unchanged. Resolution fails if no eligible predecessor
exists. Yanked caches are retained; quarantined versions are removed from managed
caches across platforms. Locked files are retried later, and the flagged version
is never selected while cleanup is pending.

Use either setting to keep daily checks and install updates manually:

```sh
uapkg config set launcher.autoLauncherUpdate false
uapkg config set launcher.autoCLIUpdate false
```

These commands use normal configuration scope: local inside a project and global
outside one. Add `--global` to edit the profile's policy from inside a project.
Local and intermediary policies override the global values.

The same minimum release age applies to CLI `latest` selection, automatic CLI
upgrades, and automatic launcher self-updates:

```json
{
  "launcher": {
    "autoUpdate": {
      "minimumReleaseAge": "3d"
    }
  }
}
```

The default is `3d`. Use integer weeks (`w`), days (`d`), hours (`h`), minutes
(`m`), or seconds (`s`), in that order, such as `1w2d`, `12h`, or `30m`.
Days are exactly 24 hours and weeks are seven days. Values are strings of 1–64
characters; spaces, fractions, signs, duplicate units, months, and years are not
supported. `"0"`, `"0s"`, and other zero-valued durations disable the cooldown.
Positive durations beyond the launcher's supported range make every release
ineligible for age-based selection. The daily check interval is independent
of the minimum age.

An automatic update selects the highest healthy release newer than the installed
version that meets the minimum age, within its published channel. The launcher
keeps using the installed version until an eligible update is available. A fresh
CLI `latest` selection also applies the age check on first install, during setup,
with `version install latest` or `version default latest`, and when a project
or `--cli-version` requests `latest`. When the cooldown selects an earlier
version, online setup and `version install latest` explain the selection on
stdout. The explanation follows the usual notice rules. For example,
`--version`, `--json`, `--debug-info`, and offline runs suppress it.

Use `uapkg launcher setup --min-release-age=0` to install the published
`latest` immediately. If your global selector is `latest`, it stays `latest`.
Setup records the version it installs as the active CLI. Ordinary commands
can reuse it, and the next setup uses your saved cooldown again.

The flag also accepts a duration. For example, `uapkg update --min-release-age=12h`
uses a 12-hour window for both CLI selection and package resolution for that
invocation. The saved settings are `launcher.autoUpdate.minimumReleaseAge` and
`packages.resolution.minimumReleaseAge`, respectively. An ordinary CLI command
can use the override while leaving the previous default CLI activation in place.
Package operations require
a CLI engine that supports the new flag. Older engines that support
`--ignore-release-age` can use that option to bypass the package cooldown.

Exact versions remain subject to moderation. Preview selectors continue to
follow the published preview and retirement rules.

Release indexes retain full RFC 3339 publication timestamps, including fractional
seconds. Historical date-only values mean midnight UTC. Eligibility is inclusive:
the release is old enough when its elapsed age reaches the configured duration.
Missing, invalid, or future publication timestamps exclude a release from
automatic updates and fresh CLI `latest` selections while the cooldown is
enabled.

Use `uapkg config get <key>` to see the effective value. Both settings default to
`true`. They require CLI 1.7.1 or later. To edit these settings while using an
older pinned CLI, select a newer version for the config command with
`--cli-version`.

The CLI repeats applicable availability notices on stdout at normal exit.
Errors and warnings about yanked or quarantined releases go to
stderr. Older CLIs display routine notices only at launcher startup. An older
launcher controls its own update checks and startup output, and its legacy notice
payload is repeated on stderr. For the launcher version alone, use
`uapkg launcher --version`.

`uapkg launcher-update` checks immediately and resets the launcher check interval.
It follows the independent launcher catalog and its published selectors. An
explicit exact launcher version stays selected until the next manual update.

Standalone launchers can update themselves. Use the original package manager to
update installations owned by npm, WinGet, Homebrew, or Scoop. The
`uapkg-install.json` receipt beside the executable records which tool owns it.
Setup stores the installed executable’s digest and its PATH changes separately
in `uapkg-bootstrap.json`, so older launchers can still read the ownership receipt.

A yanked or quarantined standalone launcher must update to healthy `latest` before
ordinary commands can run, even if automatic updates are disabled. This recovery
may install an earlier version and resumes the original command after successful
replacement. Offline or failed recovery blocks ordinary commands. Package-managed
installations instead require an update through their package manager.
`launcher-update` remains available for recovery, and `launcher --version` and
`launcher --platform` remain available for replacement verification.

Updates verify the staged executable's version before replacement. A verified
backup and transaction journal support recovery after interruption, including
Windows executable replacement. If the normal executable is unavailable, run
`uapkg.exe.backup.exe` on Windows or `uapkg.backup` on Unix, then retry the normal
launcher. Re-extracting an authenticated launcher archive is also possible without
removing profile state. Do not copy receipts from another distribution method.

## Development

Use `vp run build` for a development build or `vp run build -- --production` for
a production build. Cargo runs from `launcher/`, where Rustup reads the exact
Rust toolchain pin. `vp run launcher:format`, `launcher:lint`, and `launcher:test`
provide Rust's standard formatting, linting, and tests.

The launcher embeds a generated, launcher-only JSON Schema and its defaults from
`@uapkg/config`. Repository native build wrappers regenerate it before compiling.
`vp run launcher:schema` updates the checked-in artifact;
`vp run launcher:schema:check` checks freshness without writing. Direct Cargo
builds use the checked-in schema and do not require Node. CI checks freshness
before building native artifacts.

To build only the launcher with normal release selection and downloads, run
`vp run launcher:build` from the repository root. The executable is written to
`launcher/target/release/`. The production catalog and artifact public keys are
embedded from tracked files; no GitHub authentication or public-key environment
variables are needed. The `development` Cargo feature is not enabled.

`build:link` installs the native launcher in `~/.uapkg-development/bin` and records the local
checkout, engine entrypoint, and Vite-managed Node executable. This explicit
development installation runs local code instead of downloading project pins.
The engine retains its development banner, development service endpoints, and
`~/.uapkg-development` profile. Release launchers reject development bindings.

`build:watch` rebuilds the local engine and launcher. Failed builds leave the
previous launcher installed. `build:unlink` restores the saved installation only
while this checkout still owns it. `build:status` checks paths and command
precedence, including PowerShell resolution. See the
[development tooling guide](../tools/dev-build/README.md).

Linking adds the development directory to your user PATH when absent and records
its prior state in the snapshot. Unlink removes only the entry added by that link.
Pre-existing entries, production paths, and unrelated PATH edits are preserved.
Rebuilds retain the original snapshot baseline. Open a new terminal after a PATH
change; the running tool cannot update its parent terminal's environment.

Remove an existing npm/pnpm development link with the package manager that owns
it, for example `pnpm remove -g @uapkg/cli`. Check `Get-Command uapkg -All` and
`where.exe uapkg` for old `.ps1`/`.cmd` wrappers that still shadow the native binary.
`build:link` manages the development PATH entry; open a new terminal afterward.
The new tooling does not create or maintain command wrappers.

## Diagnostic reports

Run `uapkg --debug-info` and copy its output into a bug report. It includes the
executing CLI and launcher versions, build mode, installation owner, global CLI
default, nearest project pin, explicit version override, selection reason,
and runtime. System details include OS, CPU, memory, shell, and relevant
tools found on PATH. The running Node version is reported separately from Node
found on PATH, since standalone CLIs carry their own runtime.

`Launcher path` identifies the running launcher executable. `CLI path` identifies
the selected JavaScript entry point, or the CLI executable for a SEA build. Both
are full paths, including the home directory. When the CLI runs directly without
the launcher, its launcher path is reported as unavailable.

```sh
uapkg --debug-info
uapkg install --debug-info
uapkg --debug-info --cli-version 1.5.0
```

The flag prints the report and exits without running the requested CLI command.
It follows the launcher's version selection rules, including project pins and
explicit overrides. Diagnostics for launcher commands use the global default.
Missing selected CLIs are installed while online, and successful alias
resolutions are remembered for later invocations. Use `--offline` to require an
already installed CLI. Diagnostics skip optional upgrades and ordinary transaction
recovery, while still checking release policy and requiring recovery from a
flagged launcher. Development bindings report that local checkout execution
overrides project selection.

The report uses a fixed list of fields. It does not print credentials, environment
variables, full configuration, registry URLs, or command arguments. The CLI
reads OS, CPU and memory information directly. It reports the configured
shell name when available. Node, npm, pnpm and Git version checks run concurrently in an
isolated process. They share a 16-second probe deadline on Windows and a
five-second deadline elsewhere. The 20-second overall limit includes
collector startup. These checks disable Corepack downloads.

### Windows tool checks

On Windows, a private supervisor uses Node's built-in `node:ffi` to assign a
worker to a Windows job and verify its membership before starting any tools.
The supervisor stays outside the job. It terminates remaining processes on
timeout, cancellation or worker exit, then checks that the worker has closed
and the job has no active processes. Closing the supervisor's only job handle
also requests termination if the supervisor itself exits unexpectedly.

The supervisor reserves the final two seconds of the 20-second budget for
cleanup. Slow startup can therefore shorten the 16-second probe window.
If the CLI cannot confirm cleanup, it reports `Windows probe cleanup unconfirmed`
and keeps any versions it already received. The collection status is `partial`
or `unavailable`. Packaged smoke checks reject unconfirmed cleanup.

With a nonempty `PATH`, disabled or unavailable FFI produces
`Windows FFI unavailable`. If Windows cannot create, configure or assign the
job, the report shows `Windows job setup failed`. In either case the collector
skips all external checks. An empty `PATH` needs no job and reports all four
tools as `Not Found`. A timeout before the checks start appears as
`Collector startup timed out`.

### Interpret collection status

An `available` report includes all completed checks. A missing tool appears as
`Not Found`. A `partial` report keeps completed versions and marks failures
as `unavailable` or `unavailable (timed out)`. If the collector cannot return
any results, the report marks environment collection as `unavailable` and
still includes the CLI and system details. The diagnostic command exits
successfully even if a version check fails. If a tool times out, retry
`uapkg --debug-info` when the machine is less busy. Check that the tool
responds to its version command in the same shell. Include any
`Collection failure` line when reporting a persistent problem.

## Release preparation

CLI and launcher releases use independent version numbers, Git tags, archives,
and signed checksums. A launcher change requires a new launcher version; a
previously published product/version/platform archive is never rebuilt in place.
CLI releases continue their normal npm publication separately from native release
availability. The catalog publisher verifies artifacts and writes the public
`catalog-release` branch. Registry infrastructure builds the signed releases site.

Native release qualification exercises the actual packaged runtime in a terminal,
including interactive input, Ctrl+C, and exit-status preservation. Every supported
platform must build and run the Node single executable (SEA) before the native
CLI release can be published. A failure on any platform blocks the release.

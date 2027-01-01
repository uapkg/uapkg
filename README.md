# uapkg

A package manager for Unreal Engine plugins and reusable C++ source packages.

The native `uapkg` launcher selects the CLI version pinned by a game project's
`uapkg.json`. [Install uapkg](https://setup.uapkg.dev/) to set up the launcher
and its default CLI on Windows, macOS, or Linux. See
[installation, version selection, and updates](docs/launcher.md).

`uapkg` can [share a plugin checkout between games](docs/plugin-mounts.md),
[resolve workspace packages](docs/workspaces.md) and [build C++ shards](docs/shards.md).
For a team that needs to build without installing the CLI, see
[vendoring a project](docs/vendoring.md).

The standalone CLI bundles its runtime. If you use the `@uapkg/cli` npm
package directly, you need Node.js 26.14.0 or later and npm 11.12.1 or later.
The package does not register a command or install the launcher.

## Running scripts

Add a top-level `scripts` object to a project, plugin, or shard's `uapkg.json`.

```json
{
  "scripts": {
    "test": "node ./scripts/test.mjs",
    "test:inventory": "node ./scripts/test.mjs inventory"
  }
}
```

```sh
uapkg run
uapkg run test
uapkg run test:inventory -- --verbose
uapkg run test --if-present
uapkg run test --project
```

`uapkg run` lists the scripts in the nearest `uapkg.json`, starting in the current
directory and searching upward. A named script runs in that manifest's directory.
Inside a plugin, the default search stops at the plugin's manifest even if the
requested script is missing. Use `--project` to list or run scripts from the
nearest enclosing `"kind": "project"` manifest. This loads configuration from
the game root, so plugin-specific shell overrides stay local to the plugin.

Arguments after `--` go to the script. Use `--if-present` to succeed when a name
is missing. A missing or invalid manifest still fails, including when
`--project` cannot find an enclosing game. If the script runs, uapkg returns
its exit code.
To run a script named `help`, use `uapkg run --name=help`. The CLI reserves
`uapkg run help` for command help.

The existing `exec.shell` setting selects the shell (`cmd.exe` on Windows and
`/bin/sh` elsewhere by default). Use `uapkg config get exec.shell --show-origin`
to check the effective setting. For `--project`, check from the game root.
The shell resolves tools such as `node` through
your environment. Scripts inherit the terminal, and `term.quiet` and `term.verbose`
control uapkg's own logging. With `cmd.exe`, forwarded arguments must be single-line.

Only the named script runs. There are no automatic `pre` or `post` scripts.
Installation and packaging hooks remain under `lifecycle.scripts`.

### Script environment

Each invocation sets these variables for the script and its children. A nested
`uapkg run` refreshes the values for its own invocation.

| Variable                | Value                                                        |
| ----------------------- | ------------------------------------------------------------ |
| `INIT_CWD`              | Absolute path to the directory where you invoked `uapkg run` |
| `UAPKG_PACKAGE_NAME`    | Name in the selected manifest                                |
| `UAPKG_PACKAGE_VERSION` | Version in the selected manifest                             |
| `UAPKG_PACKAGE_KIND`    | `project`, `plugin`, or `shard`                              |
| `UAPKG_PACKAGE_JSON`    | Absolute path to the selected `uapkg.json`                   |
| `UAPKG_SCRIPT_NAME`     | Name of the running script, such as `test:inventory`         |

For example, running `uapkg run test --project` from `MyGame/Plugins/Inventory/Source`
starts the game script in `MyGame`. In Node, `process.env.INIT_CWD` still contains
the full path to the plugin's `Source` directory.

### Previewing scripts and reading JSON

```sh
uapkg run --json
uapkg run test --dry-run
uapkg run test --project --dry-run --json -- --verbose
```

`--dry-run` shows the selected manifest, command, forwarded arguments, shell,
working directory, and `INIT_CWD` without starting the shell. Avoid including
secrets in commands or arguments when sharing a preview.

uapkg supports `--json` only for listings and dry runs. Read `data.scripts`
for a listing or `data.command` and `data.args` for a preview. A dry run with
`--if-present` sets `data.skipped` to `true` when the script is missing.

To request JSON from a script that supports it, pass `--json` after `--`.
For example, `uapkg run test -- --json > results.json` saves the script's stdout.
uapkg sends its own progress messages to stderr and preserves the script's
exit code. `uapkg run test --json` fails before the script starts.

## Plugin installation and updates

uapkg installs registry and Git dependencies under `Plugins/uapkg/` relative to
the manifest root. Direct and transitive dependencies share this directory.
For example, `mesh` installs to `Plugins/uapkg/mesh` and `@studio/tools` installs
to `Plugins/uapkg/@studio/tools`. By default, ignore `/Plugins/uapkg/` in Git.
To let teammates build a clean checkout without installing uapkg, set
`"vendor": true` in the root project manifest and follow the
[vendoring guide](docs/vendoring.md). In either mode keep `/.uapkg/state/`,
`/.uapkg/preserved/` and the [shard navigation](docs/shards.md#navigate-shard-source)
link `/Source/UapkgIndex` out of Git.

Use `--dry-run` with `install`, `add`, `update`, or `remove` to preview a
dependency change. The CLI resolves the proposed graph in memory and leaves
project files unchanged, including manifests, the lockfile, installed packages,
and vendored files. Registry and Git caches may refresh during resolution.
Run the command again without `--dry-run` to apply the change.

To choose a different location, set `path` in the project's `uapkg.json`.
This example uses the default for `mesh` and places a Game Feature plugin under
`Plugins/GameFeatures/`.

```json
{
  "dependencies": {
    "mesh": "^1.0.0",
    "combat": { "version": "^2.0.0", "path": "Plugins/GameFeatures/Combat" }
  }
}
```

An explicit `overrides.<name>.path` takes precedence over the dependency's
`path`. Plugin manifests cannot choose installation paths. Existing folders
are never moved automatically. To keep a flat location such as `Plugins/mesh`,
set that path explicitly in the project.

### Selecting versions

uapkg waits three days before automatically selecting a newly published plugin version.
To change the window, run `uapkg config set packages.resolution.minimumReleaseAge 12h --global`.
Durations accept weeks, days, hours, minutes, and seconds in descending order (for example, `1d12h`).
For a single command, use `--min-release-age=12h` to change the window or
`--min-release-age=0` to disable it. When the native launcher selects a CLI for
that command, the same override applies to its release-age check.

`uapkg add mesh` selects the highest stable version that meets the minimum age and works with
your project's other plugins. The same cooldown applies to dependencies introduced by Mesh.
If a newer compatible release is held back, the CLI shows which version it selected and when
the newer release reaches the minimum age.

Use `uapkg add mesh@1.2.3` to request that exact release immediately. A range such as
`^1.2.3` also allows its explicitly declared minimum, `1.2.3`. To opt out for new plugins and
their exclusively new dependencies, run
`uapkg config set packages.resolution.applyReleaseAgeToNewPackages false --global`.
`uapkg install` reuses compatible locked versions regardless of age.

`uapkg update mesh` updates Mesh and changes other locked dependencies only as required.
Use `uapkg update mesh --recursive` to check its dependencies for optional upgrades, or
`uapkg update` to check the whole project. The update summary lists releases held back
by age. The existing `--ignore-release-age` option bypasses the package cooldown.

uapkg enables direct Unreal dependencies in the writable project or plugin descriptor.
Package-authored host integration and postinstall hooks require permission by default.
For example, `uapkg permissions approve mesh --capability integration` approves Mesh's
integration from `default`. Repeat the original install command to apply it. For authoring,
see the [integration package](packages/uapkg-integration/README.md).

### Concurrent registry updates

Projects using the same uapkg profile share a cache for each registry.
When `uapkg install` or `uapkg registry refresh` needs to update that cache,
it waits up to 60 seconds for the lock. If another process takes over the
lock, the caller can wait up to 60 seconds from the observed handoff.
The total lock wait cannot exceed 120 seconds. A heartbeat, a missing file
or an incomplete lock record cannot extend the wait.

Git operations have separate timeouts. Two installs in the same workspace
also need the workspace lock. The second install can time out after 30
seconds while the first is still waiting for the registry.

| Diagnostic                                             | What to do                                                                                                                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOCK_ACQUISITION_FAILED`                              | Check the registry name, lock path and elapsed wait. Let the other registry operation finish, then retry.                                                                 |
| `WORKSPACE_COMMAND_FAILED` with a workspace timeout    | Wait for the command in that workspace to finish, then retry.                                                                                                             |
| `IO_ERROR` with `EPERM` on the registry's `.lock` file | Windows access retries take up to 10 seconds within the registry wait. If the error persists after other operations finish, check permissions on the reported cache path. |

uapkg rechecks ownership before removing an abandoned registry lock. A
delayed heartbeat alone does not mean the owner has exited. Never delete
an active lock. Keep your project's `uapkg.lock` in place during recovery.

Terminal and JSON timeout reports include the last observed PID and
heartbeat age when available. For scripts, read `lockPath`, `waitedMs` and
`timeoutMs` from the `LOCK_ACQUISITION_FAILED` diagnostic's `data` object.
`timeoutMs` is the effective deadline measured from the start of the wait.
`timeoutReason` is `no-progress` when the owner wait expires and `total`
when the overall limit expires. `ownerTimeoutMs`, `maxWaitMs` and
`ownerChanges` report the two limits and the number of observed handoffs.
When available, `ownerObservedMs` measures how long the caller has observed
the last owner. Treat it, `registryName`, `ownerPid` and `heartbeatAgeMs` as optional.

### Shared plugin archives

Projects using the same profile share a cache of verified registry plugin
archives. Before storing a download, uapkg checks the size and SHA-256 of
any existing copy. If it matches, other projects can keep reading it, even
on Windows. If the copy is damaged, only one writer at a time can repair it.

If a directory or link occupies an archive path, `ARCHIVE_CACHE_CONFLICT`
identifies the entry. Inspect it and move it aside before retrying. For
`ARCHIVE_CACHE_PUBLISH_FAILED` or `ARCHIVE_CACHE_REPAIR_FAILED`, check the
reported path for write access, free space and programs holding the file open.

### Package download retries

For HTTP(S) plugin and shard archives, the default is five concurrent
downloads with a 300-second timeout per attempt. After a temporary connection
failure, interrupted response or HTTP 408, 429, 500, 502, 503 or 504, uapkg
waits 100–200 ms before the first retry and 250–500 ms before the second.
The randomized waits help simultaneous installs avoid reconnecting together.
If the server requests a longer wait in `Retry-After`, uapkg honors it up to
30 seconds. For a longer delay, automatic retries stop. Try again later.

Set `network.retries` to `0` to disable retries. The default is `2` after
the initial request. Additional retries use increasing waits capped at 30
seconds. `network.timeout` is in seconds and `network.maxConcurrentDownloads`
controls parallel downloads.

Invalid URLs, rejected redirects, HTTP 401, 403 or 404 responses and local
write failures stop immediately. Check the final attempt, transfer stage and
reported error code in the terminal or JSON output. For `ECONNREFUSED`, check
that the archive server is accepting connections. For `ENOSPC`, free space
on the drive containing your temporary directory.

### Install from Git

`uapkg add https://github.com/example/game-tools.git --subdirectory Plugins/Mesh --branch ue5`
installs the contents of the selected plugin folder. Omit `--subdirectory` for a plugin at the
repository root. Omit `--branch` to follow the remote default branch, or use `--commit <full-sha>`
to request an exact commit. Use your existing Git credentials for private repositories.
The lockfile records the resolved commit and integrity for Git sources.

A plugin with a single root `.uplugin` descriptor can be installed without `uapkg.json`.
Use `--name` to give a plain plugin a package name. Plugins with a manifest can also declare
dependencies and request lifecycle permissions. Plugin lifecycle hooks and integrations require approval for
the specific locked revision.

Commit `uapkg.json` and `uapkg.lock` so teammates install the same commit. Run
`uapkg update mesh` to advance a branch. The plugin is installed as ordinary files. Updates
preserve generated files and stop if they would overwrite a local edit.

If another plugin declares a version-only peer, the Git revision must declare
a compatible `version` in its `uapkg.json`. For example, a plugin requiring
`mesh@^2` cannot use a Git checkout that declares `1.4.0`. A
`GIT_VERSION_CONFLICT` diagnostic identifies the selected revision and the
unmet range. In JSON, check `data.peers` on that diagnostic for the plugins
that require the peer. Select a compatible revision or correct the requirement.

### Use an existing plugin or shard

Declare a source checkout with `local:`. The path is relative to the manifest that declares it.
Each plugin has its own `uapkg.json` and one root `.uplugin` file. Only explicitly declared
packages participate. Install follows their declared dependencies, including plugin peers.

```json
{
  "kind": "project",
  "name": "orbit",
  "version": "1.0.0",
  "dependencies": {
    "inventory": "local:./Plugins/Inventory",
    "crafting": { "local": "../Shared/Crafting", "path": "Plugins/Team/Crafting" },
    "common": "local:../Shared/Common"
  }
}
```

`uapkg add ./Plugins/Inventory` reads the package name and kind from the checkout.
Plugins already visible to Unreal stay in place. For other local plugins,
uapkg creates a [project-owned plugin directory](docs/plugin-mounts.md) at the
configured install path. The game's binaries and intermediate files stay there.
Source and content directories link to the original checkout. Keep a shared
checkout outside every game's plugin search paths to isolate its build outputs.

Use relative paths on the same drive as the project. Edit the original checkout.
Run `uapkg sync` in each game after adding a top-level directory or changing a
copied SDK file, even in projects without shards. Run `uapkg install` when the
local descriptor, dependency declarations or `mount.inputs` change. Removing
a dependency leaves its checkout intact.

Commit `uapkg.lock` with the manifest. Format 4 records local paths, dependency metadata
and resolved shard instances. Projects using workspaces or catalogs use format 5. A frozen install checks the local package manifest's
resolution inputs and plugin descriptor. You can edit local C++ without refreshing the
lockfile. A teammate or CI worker needs the same relative checkout layout.
Use registry or Git declarations before packing a distributable package.

When uapkg writes a changed lockfile, it sorts JSON object keys consistently
across commands. Your next update may reorder existing keys once. Array order
is preserved.

Package names such as `my-plugin` and `@my-team/my-shard` use lowercase letters
and digits with single interior hyphens. Neither part may start or end with a
hyphen or contain consecutive hyphens. The full name can contain up to 214 characters.

Every [shard](docs/shards.md) declares a `shardType`. An `embedded` shard compiles
once per consuming Unreal module. A `runtime` shard gets one generated project
module per resolved instance, so callers can [share state](docs/shards.md#share-state-across-modules).
Either type can depend on either type. Unreal builds only the runtimes reachable from active consumers.
Multiple versions can coexist even within one module.

Unreal keeps each [runtime shard](docs/shards.md#runtime-lifecycle) loaded from
first use until application shutdown. Lifecycle callbacks are optional.
Before [unloading a consumer plugin](docs/shards.md#unloading-a-consumer-plugin),
stop its workers, unregister its callbacks and release its resources.

Run `uapkg add common` for a published shard or `uapkg add ../Shared/Common`
for a local one. Declare plugins and shards together in `dependencies`. The CLI reads
the package kind from the registry or checkout. Registry entries without a `kind`
describe plugins.

To [ship tests with a package](docs/shards.md#shipping-tests-and-optional-code), use
ordinary Unreal source files and target conditions. All declared packages participate
in version resolution, even when a target excludes their code.

Use `uapkg why common` to trace up to 50 dependency paths to `common` and see
which registry or checkout supplied each instance. Use `uapkg list --shards`
to see the resolved versions and `uapkg why common --runtime`
to see which packages share each runtime. Both reports work offline after installation.
Shards can use existing Unreal types. Declaring reflected types in a runtime shard
requires [an experimental opt-in](docs/experimental/runtime-shard-reflection.md).
Run [`uapkg experimental list`](docs/experimental.md) to inspect the nearest manifest.

In C++, `acme` and `@acme/common` have [separate namespaces](docs/shards.md#scoped-names-and-aliases)
under `uapkg::pkg::acme` and `uapkg::org::acme::common`.
Both types expose functions directly on the package namespace. Game code calls
`uapkg::pkg::common::GetRegistry()`. A dependent shard calls `deps::pkg::common::GetRegistry()`.
Create a shard with `uapkg init --kind shard --shard-type embedded` or
`uapkg init --kind shard --shard-type runtime`. The [authoring guide](docs/shards.md)
covers `UAPKG_EMBEDDED`, `UAPKG_RUNTIME`, `UAPKG_EXPORT`,
[package metadata](docs/shards.md#read-package-names-and-versions) and
[target-specific module rules](docs/shards.md#select-dependencies-for-an-unreal-target).
Use `Uapkg.AddShards(this, ConditionalAddModuleDirectory, "common", "pricing")`
to select several shards. Shards can [request Unreal modules](docs/shards.md#request-unreal-modules-for-embedded-code)
through `build`. After adding, renaming or deleting a shard `.cpp`, run
[`uapkg sync`](docs/shards.md#refresh-c-sources-offline) to refresh generated files offline.
Use `uapkg sync --index` to refresh IDE navigation once without changing
`install.shardIndexing`.

Ignore `/Source/UapkgShardRuntime/` for normal installs. [Vendored projects](docs/vendoring.md)
commit that directory so Unreal can build runtime shards from a clean checkout.

### Develop plugins and shards together

List project-owned package folders in the project's `uapkg.json`. Each member has
its own manifest. Project modules under `Source/` use the root manifest.

```json
{
  "kind": "project",
  "name": "orbit",
  "version": "1.0.0",
  "workspaces": ["Plugins/Game/*", "Shards/*"],
  "catalog": { "counter": "^2.0.0" },
  "dependencies": { "inventory": "workspace:*" }
}
```

Use `"dependencies": { "counter": "catalog:" }` in any member that wants this range.
Membership leaves the project's plugin enablement settings alone. One install
resolves all members and writes one project lockfile.

```sh
uapkg install
uapkg add counter@catalog: --workspace inventory
uapkg run test --workspaces --if-present
uapkg pack --workspace inventory
```

See [Workspaces and catalogs](docs/workspaces.md) for named catalogs, member
selection and the declarations that ship in an archive.

Git plugin declarations can use different branches or commit pins when they
resolve to the same commit in the same repository, subdirectory and registry
context. The lockfile records the selectors together. Frozen installs use the
locked revision. If an update moves a branch away from another required
revision, choose one revision with a project override or align the declarations.

### Override a plugin or shard

Put overrides in the project's `uapkg.json`. They apply to direct and transitive
requirements. A rule by itself never adds a dependency. For example, a game can
pick one version of Mesh and replace only v2 of Common while leaving v1 alone.

```json
{
  "overrides": {
    "mesh": "1.4.2",
    "@studio/common@^2": { "version": "2.3.1", "registry": "studio", "path": "ThirdParty/CommonV2" },
    "@studio/common@2.0.0": "2.0.5",
    "pricing": { "git": "https://example.com/team/pricing.git", "branch": "fix" },
    "crafting": "link:../Crafting"
  }
}
```

uapkg matches the original version once. An exact selector wins over a range,
then a bare package name applies as a fallback. The winning rule supplies the
whole replacement. In the example, Common 2.0.0 gets 2.0.5 without inheriting
the custom registry or path. Overlapping ranges with different replacements are
an error. Use disjoint ranges or an exact selector to resolve the conflict.

An explicit replacement can exceed a consumer's declared version range. uapkg
continues and reports `OVERRIDE_RANGE_MISMATCH` with the affected consumer and
version. Check compatibility before shipping. Unreal plugins still need one
compatible installation across the graph. Shards can keep multiple versions.
Package identity, source integrity and checkout ownership checks still apply.
Change a permanent `local:` dependency at its declaration.

Use `uapkg add common@2.3.1 --pin` to write a project-wide override alongside
the direct requirement. Commit the resulting manifest and lockfile together.
For qualified rules, the lockfile records the matched selector and original
versions so a frozen install can repeat the choice.

### Review a frozen install failure

`uapkg install --frozen` checks the project against `uapkg.lock` without
choosing new versions. If the registry is unreachable and there is no usable
cache, validation stops with `REGISTRY_UNREACHABLE`. Check the registry URL,
ref and Git credentials, then retry `uapkg install --frozen` with the same
lockfile. A failed registry lookup alone does not produce a lockfile report.
If a cached copy is available, uapkg can continue with a warning.

When uapkg identifies a separate mismatch, inspect the
issues under `LOCKFILE_OUT_OF_SYNC`. In `--json` output, the diagnostic's
`data.issues` can identify a missing package, a changed source or a version
mismatch. For a changed pin, compare `locked` and `requested`. For a missing
package, only `requested` is available. A
[registry shard override](docs/shards.md#install-update-and-distribute)
mismatch also shows the dependency path.

If the change was intentional, run `uapkg install`, review the lockfile diff
and commit it with the manifest. Otherwise restore the intended declaration.
Rerun `uapkg install --frozen` to confirm the project is reproducible.

When uapkg writes a lockfile report, the diagnostic includes its path. The
active profile's `logs/` directory (normally `~/.uapkg/logs/`) keeps the 100
most recent reports across projects. If the report cannot be written, the
diagnostic lists every issue.

### Test a plugin from a sibling folder

Use `link:` for a temporary replacement of a registry or Git dependency.
The object form preserves an override pin, for example
`{ "version": "1.4.2", "link": "../MeshTools" }`. Replace any old
`overrides.<name>.local` field with `link` before running the CLI.

From the project folder, run `uapkg link mesh-tools ../MeshTools`. The package must already
be in the project's dependency graph. The command records the folder in `uapkg.json`
and creates a [project-owned plugin directory](docs/plugin-mounts.md). Edits under
a linked `Source/` or `Content/` are live in both directions. Edit copied files in
the checkout and run `uapkg sync` to refresh them. Each game builds its own binaries.

Keep the checkout outside Unreal's plugin search paths. If another copy of the
same plugin is visible, [resolve the duplicate](docs/plugin-mounts.md#avoid-duplicate-plugins-with-temporary-links)
before linking, installing or syncing. You can still run `uapkg unlink mesh-tools`
to restore the managed release. Unlink warns if a duplicate remains.

Linking a plugin switches that plugin alone. If you link before the first install
or the CLI reports missing dependencies or shard bindings, run `uapkg install`
before building. The JSON result flags this with `data.installRequired: true`.

When the sibling folder has a plugin `uapkg.json`, `uapkg link ../MeshTools` reads the
package name from that file. For a plain Git plugin with only a `.uplugin` descriptor,
use the two-argument form to supply the package name.

To switch folders, run `uapkg link mesh-tools ../OtherMeshTools`. The project now
uses that folder and both folders keep their edits. If you edit the `link` path in
`uapkg.json` directly, run `uapkg install` to apply it.

Removing a temporary plugin link from `overrides` and running `uapkg install`
restores the managed package and its saved patch. uapkg verifies the recorded
link identity and destination before switching. A redirected or unowned link
must be resolved explicitly. Neither workflow edits the checkout.

Linked plugins can use dependencies already present in the lockfile. uapkg
checks the checkout's dependencies and peers for cycles, including across
other links. Use `local:` to resolve new dependencies from the checkout.

If the link disappears, run `uapkg link mesh-tools` to reconnect the folder already
recorded in the project manifest, or `uapkg unlink mesh-tools` to return to the
project dependency. A healthy link reports that it is already linked. If the
source folder moved, pass its new location.
Use `uapkg list` to see the active checkout, whether the mount needs a refresh
and whether a saved patch is suspended. `uapkg patch status mesh-tools` checks
the installed link and shows how to proceed if the folder is missing or was
replaced. A redirected child link or an edited managed copy can block a switch.
[Resolve the conflict](docs/plugin-mounts.md#ownership-and-recovery) before retrying.
Repeating unlink succeeds when the plugin is already unlinked.

To see what a switch would do, add `--dry-run` to the link or unlink command.
If the switch needs `--force`, the first preview explains why it is blocked and
shows which edits forcing it would discard or where it would keep a different plugin.
`uapkg unlink mesh-tools --dry-run` shows which dependency it would install
and which saved patch it would apply. Run the same command without `--dry-run`
to make the switch.

If linking would replace an installed plugin with edits, run `uapkg patch update mesh-tools`
to save them, then retry the link. The diagnostic lists affected files and any selection flags
they need. New build and editor files are grouped separately. Empty directories
alone allow the switch to proceed. If generated files remain after saving your edits,
retry with `--force` to discard them. Unlink still
applies the project's saved patch.

If you replace the install folder yourself, `link --force` and `unlink --force` can
also discard a copy of the expected plugin. uapkg checks the package name in its plugin
manifest and the filename of its single top-level `.uplugin` descriptor. For a plain Git
copy without a manifest, the files must exactly match the recorded installation, including
any saved patch. uapkg keeps a different plugin or an unrecognized folder under
`.uapkg/preserved/` and prints its location. When the folder has a valid
plugin manifest, the message includes its package name. A folder containing `.git` or
`.uapkg` stays in place and the switch stops.

```json
{
  "kind": "project",
  "name": "orbit",
  "version": "1.0.0",
  "dependencies": { "mesh-tools": "^1.4.0" },
  "overrides": { "mesh-tools": "link:../MeshTools" },
  "patchedDependencies": { "mesh-tools@1.4.2": "patches/mesh-tools@1.4.2.patch" }
}
```

The folder argument is relative to your current directory. The saved path is relative
to the project manifest. Linking suspends this package's saved patch and preserves its
registry version or Git commit in `uapkg.lock`. `uapkg unlink mesh-tools` resolves the
current `uapkg.json`, verifies and applies its declared patch, and updates the lockfile
when the operation succeeds. The local plugin folder keeps its edits. A
frozen install lists every link override that must be unlinked, with its folder
and unlink command.

For a personal link, run `uapkg unlink mesh-tools` before staging `uapkg.json`.
Committing the link in `overrides.mesh-tools` makes every developer's install look for the
plugin folder at that same project-relative path.

If Git shows the linked plugin as untracked, add its repository-relative
path to your clone's `.git/info/exclude`, for example `/Plugins/uapkg/mesh-tools` when the
project is at the repository root. If Git tracks files under the install path, both
`link` and `link --dry-run` report the count when switching. Run `uapkg unlink mesh-tools`
before staging changes to that folder.

### Installation state and recovery

uapkg keeps installation receipts, local checkout paths, workspace locks, lifecycle
work directories and recovery records under `.uapkg/state/`. It creates `.uapkg/state/.gitignore`
to keep these files out of Git. Run `uapkg install` to add the rule to existing
state. If Git already tracks those files, `git rm -r --cached -- .uapkg/state` stages
their removal from Git and keeps them on disk. Files such as `.uapkg/config.json` and
`.uapkg/integration.ts` can still be shared.

If state goes missing after a completed installation, keep `uapkg.lock` and run
`uapkg install`. uapkg can [rebuild verified receipts](docs/vendoring.md#recover-a-completed-installation)
without overwriting your installed sources. Check for older backups under
`.uapkg/state/preserved/` before clearing state. Never clear it during an interrupted operation.

Commit `.uapkg/integration-ownership.json` with the Unreal descriptor or source edits
uapkg manages. This lets another checkout remove those edits while preserving the
project's own plugin settings and source code.

#### If an install fails

uapkg prepares the dependency graph before replacing installed plugins or shards.
If a required package fails to download or verify, the previous installation and
lockfile stay in place. On a first install, uapkg leaves no partially installed
plugins or shards. Verified archives and empty work directories can remain.

If an update stops while writing files, **keep `.uapkg/state/` intact and run
`uapkg install` before opening Unreal**. The journal in `.uapkg/state/transactions/`
records whether the update committed. Recovery restores the previous installation
before that point and finishes cleanup after it. A preview reports pending
recovery without applying it.

If restoring files also fails, uapkg lists the original error first, followed by
each distinct recovery error. For example, a locked `uapkg.lock` can prevent
publication and a separate lock on `uapkg.json` can prevent restoration.
`WORKSPACE_RECOVERY_FAILED` means recovery is still pending. Save conflicting
edits separately, resolve each reported problem and rerun `uapkg install`.
Both `uapkg sync` and `uapkg sync --index` stop before refreshing files while
an installation or manifest update needs recovery.

When staging generated shard files fails validation, the error identifies the
affected entry and metadata field. If cleanup also fails, uapkg reports the
remaining staging path separately. If a saved shard journal is invalid, keep
the transaction directory intact for recovery. The error identifies the
journal file.

Installation hooks and Unreal project integration run after the packages commit.
If setup fails, the installed packages stay in place. Follow the retry instructions
in the diagnostic. Check any external changes made by a failed hook before
running it again. uapkg cannot undo those changes.

For recovery steps, see [a conflicting plugin file or backup](docs/plugin-mounts.md#ownership-and-recovery),
[an interrupted shard install](docs/shards.md#recover-an-interrupted-shard-install)
or [an unfinished vendor inventory](docs/vendoring.md#finish-an-interrupted-inventory-update).

#### Read an installation report

Each `--json` document includes only the first occurrence of each diagnostic
marked `emitPolicy: "once"`. For example, if several packages use the same
unavailable registry, you see one warning for that failure. Different
registry aliases or causes still produce separate warnings. Text output
applies the same rule across the CLI process.

For `REGISTRY_UNREACHABLE`, read `data.gitExitCode` for the Git process exit
code and `data.httpStatus` for an HTTP error explicitly reported by Git.
Both fields are optional. For example, Git can exit with code 128 after
a connection failure without receiving an HTTP response. If a server
returns HTTP 403, the same diagnostic can include both 128 and 403.

In `uapkg install --json`, check `status` and `diagnostics` first. Some errors
stop the command before it can produce an installation report. When a report
is available, use these fields to decide what to retry.

| Field               | Meaning                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `data.transaction`  | `unchanged` means activation never started. `rolled_back` means the old installation was restored. `committed` means the new installation is in place. |
| `data.prepared`     | Plugins prepared but withheld when the install failed.                                                                                                 |
| `data.installed`    | Plugins activated by this command.                                                                                                                     |
| `data.shards`       | Planned shard actions. Check the transaction outcome to see whether they took effect.                                                                  |
| `data.finalization` | `lifecycle_failed` or `vendor_failed` identifies the setup step that failed after commit.                                                              |

For a failed file operation, look in `diagnostics[].data` for `phase`,
`operation`, `filePath` and `journalPath`. A rename also includes `sourcePath`.
Check `reason` and, when available, `fsCode` for the underlying error.

### Save and reproduce a plugin patch

Edit the installed plugin in the project's `Plugins` directory and test it in Unreal. Run
`uapkg patch status mesh-tools` to see which files differ from the expected installation.
Add `--diff` to review the selected text edits since the last saved patch. On the
first capture, the diff compares your edits with the original plugin. Binary files
appear by name.
`uapkg patch update mesh-tools --dry-run` previews a capture. Run
`uapkg patch update mesh-tools` to save it. The output counts selected and skipped
changes and shows how to include skipped assets that require an explicit selection.
Updating regenerates the patch against the
original registry artifact or Git commit, including previously saved changes.

Use `--include` and `--exclude` with plugin-relative files, directories, or
quoted glob patterns. Both filters use case-sensitive Minimatch patterns and accept
forward or backward slashes on every platform. An existing file or directory name
matches literally, including names containing brackets. A directory selects its
descendants, and exclusions take precedence. This command previews C++ edits
outside generated directories.

```sh
uapkg patch status mesh-tools --diff --include "Source/**/*.cpp" --exclude "**/Generated/**"
```

Use the same filters with `patch update` to save that selection.
New generated build output is excluded by default. Review binary assets separately and
use `--include-binary-changes` to capture their exact bytes. Commit the patch file,
project manifest and lockfile together. A clean `uapkg install --frozen` verifies the source
and patch digests and recreates the patched plugin. When moving to another version or
Git commit, remove or port the old patch explicitly.

For a one-time exception on `install`, `add`, `update`, or `remove`, choose the flag
for the problem you want to tolerate.

- `--allow-unused-patches` skips declarations whose package is absent or resolves to a
  different version or Git commit. For example, `uapkg update mesh-tools@1.5.0 --allow-unused-patches`
  can install 1.5.0 while you port a patch for 1.4.2.
- `--ignore-patch-failures` installs the verified upstream plugin if a matching patch
  conflicts with its files. uapkg discards all edits from that patch, including edits
  to files that succeeded before the conflict.

Both options report skipped patches in text and JSON output. The declaration and patch
file stay in the project, and the next ordinary install checks them again. Missing
patch files, invalid patch metadata, and source verification errors still fail the
command. A frozen install rejects both options. `--dry-run` checks which declarations
match during resolution and leaves file-level conflicts for the actual install.

Use `uapkg patch update mesh-tools --binary --dry-run` to see how much each
selected binary file contributes and the size of the complete patch, including
changes saved earlier. On the first save, the preview also shows which Git
attributes file needs a line-ending rule. If the default patch filename is in
use, uapkg picks the first free suffix (`-2.patch`, `-3.patch`, and so on),
shows the chosen path in the preview, and records it in `uapkg.json` when you save.

Use `uapkg patch show mesh-tools` to review the saved text diff and the names of
changed binary files. It works from a fresh project checkout and while a local
plugin is linked. `uapkg patch status mesh-tools` shows edits since the last save.

`uapkg patch remove mesh-tools --dry-run` previews removal. Run
`uapkg patch remove mesh-tools` to remove the project's patch and update the
lockfile. In an installed plugin, removal returns affected files to their
upstream contents and keeps unrelated edits. If unsaved edits would be lost,
the first dry run lists them. Add `--force` to discard those edits when removing
the patch. A linked sibling
keeps its contents and the next unlink installs the original plugin.

To drop one file from a saved patch, run
`uapkg patch remove mesh-tools --include "Content/Preview.uasset" --dry-run`.
The preview shows which saved entries would be removed and which would remain.
The same file, folder and glob filters used by `patch update` work here. Removing
the last entry removes the patch. While a plugin is linked, removing entries
changes the project's saved patch for the next unlink.

When saving a patch in a Git project, uapkg checks the attributes for that patch path.
If the patch needs a line-ending rule, uapkg adds one for that file and prints the
`.gitattributes` path to commit with the patch. This keeps the bytes verified by
`uapkg.lock` consistent across machines.

Only project manifests can activate dependency patches. If two plugins require the same
transitive dependency, both use the project's patched copy. Plugin authors can supply a
patch as an ordinary file and test it in a sample project.

## Prerequisites

- [Git](https://git-scm.com/)
- [Vite+ (`vp`)](https://viteplus.dev/guide/) installed globally
- [Rustup](https://rustup.rs/) for building the native launcher

Node.js and pnpm do not need separate global installations. During the initial
`vp install --frozen-lockfile`, global `vp` reads `.node-version` and
`packageManager`, provisions Node.js 26.14.0 and pnpm 11.22.0, and performs the
install. After that, `vp` automatically uses the repository's local Vite+
toolchain.

## Setup

```sh
git clone https://github.com/uapkg/uapkg.git
cd uapkg
vp install --frozen-lockfile
vp hooks status
```

The install lifecycle configures the committed Vite+ hooks. If hooks were
disabled locally, restore them with `vp hooks enable --hooks-dir .vite-hooks`.

Use `vp env doctor` to diagnose runtime declarations and `vp toolchain` to see
the selected local tool versions.

## Validation

```sh
vp check
vp test run
vp run launcher:format:check
vp run launcher:lint
vp run launcher:test
```

`vp check` runs Oxfmt, Oxlint, and type-aware TypeScript checks. The pre-commit
hook runs `vp staged`, limiting fixable checks to staged files. The pre-push
hook runs the workspace test suite with `vp test run`.

## Builds

The root build compiles the TypeScript engine and Rust launcher. It preserves
build metadata, profile isolation, and artifact verification while using
`vp pack` for package compilation. It defaults to a development-stamped build:

```sh
vp run build
vp run build -- --production
```

The development workflow is available through the root tasks:

```sh
vp run build:link
vp run build:watch
vp run build:status
vp run build:unlink
vp run build:clean
```

See [the development-build tooling guide](tools/dev-build/README.md) for build
modes, global linking, profiles, cleanup, and verification behavior. See
[the consumer-bundle guide](tools/consumer-bundle/README.md) when another
repository needs unreleased uapkg workspace packages.

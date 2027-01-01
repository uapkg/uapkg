# uapkg

## 1.11.12

### Patch Changes

- Keep system details and completed tool versions in `uapkg --debug-info` when a version check stalls. On Windows the checks share a 16-second probe window within a 20-second collection budget. The CLI groups tools and their descendants in a Windows job and reports when it cannot confirm cleanup.

- When a registry is unreachable and no usable cache exists, `uapkg install --frozen` now asks you to restore access and retry with the same lockfile. The failed lookup alone no longer triggers `LOCKFILE_OUT_OF_SYNC` or writes a mismatch report. Independently detected mismatches still appear.

- Deduplicate diagnostics marked `once` within each JSON document. Packages affected by the same registry outage now share one warning. Different registry aliases and distinct failures keep separate diagnostics.

- The `@uapkg/cli` npm package now requires Node.js 26.14.0 or later. The npm minimum remains 11.12.1. The standalone CLI still includes its own runtime.

- Reduce timeouts when several projects refresh the same registry. Each confirmed lock handoff gives a waiting install or refresh up to 60 seconds from the handoff, capped at 120 seconds overall. An unchanged owner still has a 60-second limit.

- Show whether a registry lock wait ended because the owner stopped changing or the total limit expired. Terminal and JSON reports include the wait limits and observed handoffs. In JSON, `timeoutMs` includes any extensions.

- Report Git exit codes separately from HTTP errors. `REGISTRY_UNREACHABLE` now exposes `gitExitCode` and includes `httpStatus` only when Git reports an HTTP error. Git exit 128 no longer appears as HTTP 128. Both codes are optional, as is `GIT_ERROR.data.exitCode` when Git returns no exit code.

## 1.11.11

### Patch Changes

- Reduce timeouts when several projects update the same registry. Installs and registry refreshes now wait up to 60 seconds for the shared cache lock. On Windows, persistent access denials still have a 10-second limit within that wait.

- Recover abandoned registry locks without interrupting a running process whose heartbeat is delayed. Concurrent recovery attempts recheck ownership before removing a stale lock.

- Show the registry name, lock path and elapsed wait in terminal and JSON timeout reports. Include the last observed owner PID and heartbeat age when available. JSON reports also include the configured timeout.

## 1.11.10

### Patch Changes

- Explain which packages require incompatible versions when a new dependency rules out a previously locked version. The conflict report includes peer requirements.

- Give recovery steps for edited vendored files on a fresh checkout. Patch suggestions account for local installation receipts and ambiguous package sources.

- Write lockfile keys in a consistent order across installs, patch changes and local links so returning to the same dependency graph avoids formatting-only diffs.

- Prevent partial installs when a plugin or shard fails to download or verify. uapkg prepares the full dependency graph before replacing installed packages or updating `uapkg.lock`.

- Recover managed plugins, local links, shard files and receipts together with the manifest and lockfile after an interrupted install. Run `uapkg install` to resume recovery. uapkg preserves conflicting edits and keeps the journal until rollback finishes.

- Fix intermittent Windows install failures when another project has a verified plugin archive open. uapkg reuses valid archives and coordinates repairs to damaged entries. Cache errors identify the package, path and cause.

- Retry temporary plugin and shard download failures with short randomized waits. uapkg honors `Retry-After` up to 30 seconds and stops for longer delays or permanent errors. Terminal and JSON diagnostics show the failed stage, attempt and known error code.

- Prevent `uapkg sync` from using an uncommitted lockfile. The new `uapkg sync --index` option refreshes IDE navigation for one run without changing your settings. Both commands stop before refreshing files if installation recovery is pending.

- Accept valid Windows file IDs that Node reports as negative when checking plugin ownership, shard transactions, IDE links and vendor inventories. Shard validation errors now distinguish invalid staged metadata from a damaged recovery journal.

- Identify the file and operation that failed during installation. Report distinct restoration and cleanup failures alongside the original error. JSON diagnostics include the transaction phase, affected paths and filesystem error code when available.

- Run installation hooks and update Unreal project settings after packages commit. Install reports distinguish prepared plugins from installed ones. If setup fails, the packages stay installed and uapkg explains how to retry.

## 1.11.9

### Patch Changes

- Fix intermittent `EPERM` failures on Windows when concurrent installs or registry refreshes share a cache. uapkg now retries lock access while another process releases the lock. If access remains blocked, the error identifies the lock file and explains when to retry and when to check permissions.

## 1.11.8

### Patch Changes

- Give each game its own Unreal binaries, module manifests and generated headers for external local plugins and temporary links. Keep a shared checkout outside Unreal's plugin search paths. Source and content edits stay live. Run `uapkg sync` in each game to refresh copied SDK files or new top-level directories. Plugin authors can declare additional SDK files in `mount.inputs`.

- Detect duplicate Unreal plugins before applying a temporary link, including copies visible through junctions and additional plugin directories. If a mount refresh was interrupted, `PLUGIN_MOUNT_RECOVERY_CONFLICT` identifies an edited file or backup and explains how to preserve it before retrying.

- Explain stale plugin and registry shard pins in `uapkg install --frozen` with the locked and requested sources or versions. Git peer conflicts now identify the selected revision, the plugin that requires the peer and its version range.

- Recover generated shard bindings, runtime modules and build rules together with the manifest and lockfile after an interrupted install. Previews report pending recovery without changing project files. Recovery preserves conflicting edits even with `--force`.

- Recover interrupted vendor inventory updates, including when enabling or disabling vendoring and changing patches. If uapkg reports `VENDOR_FINALIZATION_PENDING`, resolve any reported conflict and run `uapkg install` before verifying the project offline.

- Fix temporary directory creation on Windows when long project or temporary paths previously interrupted installation, Git operations or lifecycle hooks.

## 1.11.7

### Patch Changes

- [`06515a9`](https://github.com/uapkg/uapkg/commit/06515a9318cc46b560af9fdabdb9c5c0d8cc4dfa) - Keep `uapkg why` responsive on deeply shared dependency graphs by counting paths exactly and showing up to 50 examples across resolved instances. Include each dependency's origin and lockfile identity so identical versions from different registries can be distinguished in text and JSON.

## 1.11.6

### Patch Changes

- [`a3109e3`](https://github.com/uapkg/uapkg/commit/a3109e348ae7db384cc43c74949a77cebfdf3a1f) - Keep project files unchanged when previewing dependency changes with `--dry-run`. Check shard ownership before replacing generated Unreal modules, and wait for concurrent registry updates before diagnosing an incomplete cache.

## 1.11.5

### Patch Changes

- [`78477a7`](https://github.com/uapkg/uapkg/commit/78477a7f0fcd6d10af2bb44775c2423106ecd5e2) - Detect cycles introduced by linked plugins and restore managed files and patches when a link override is removed. Version-only plugin peers can use compatible host providers across sources. Equivalent Git selectors now share a pinned plugin revision. Normalize default registry inheritance consistently when checking package claims.

## 1.11.4

### Patch Changes

- [`9c27e7f`](https://github.com/uapkg/uapkg/commit/9c27e7fdecb87aa7f59cddfccaff18ee755c617a) - Fix intermittent crashes in the packaged CLI when packing archives or downloading plugins, shards and release assets. Local version conflicts now identify the checkout and unmet requirements. Vendoring errors identify the affected package and why its source cannot be included.

## 1.11.3

### Patch Changes

- [`36defb7`](https://github.com/uapkg/uapkg/commit/36defb7cae9b0807c112a6b2c3404aaa77eacb0f) - Runtime shard reflection is now an opt-in experiment. Add `"experimental": { "runtimeShardReflection": true }` to the runtime and every consuming manifest, including the project. Use `uapkg experimental list` with optional `--json` to inspect the nearest manifest. Installs validate each dependency path against the selected registry versions and package contents. This unstable feature may be removed and is unsuitable for production.

  Runtime shards can declare private Unreal types across headers under `src/reflection/` or in `src/reflection.h`. Mark references between reflected types with `UAPKG_REFLECTED(Type)` so unrelated C++ names stay intact. Include only the types an implementation needs through `uapkg/reflection/` and define reflected methods in `.cpp` files. Each runtime version gets unique native headers and types, including in vendored builds. Run `uapkg sync` after editing reflection headers. The IDE index now follows runtime implementations and reflected members to the original shard sources.

  Runtime shards can expose Unreal types under `include/reflection/`. Import selected headers by package name and use readable dependency types in C++ and reflected declarations. Run `uapkg sync` after editing a public runtime header.

  Shard authors must list direct dependencies in `build.privateShards` or `build.publicShards`. New additions default to private. Use `uapkg add <name> --public` for a public dependency. Removal cleans up both lists. Use `build.conditions` to switch visibility between targets, guard literal imports in C++, and select entire runtime reflection headers with `reflectionHeaders`. UnrealBuildTool links active public dependencies transitively.

  Runtime shards can define optional callbacks in `src/lifecycle.cpp`. Use `Startup` and `EngineReady` to initialize shared resources. Signal workers in `EngineStopRequested` and `ShutdownRequested` before releasing resources in `EngineStopping` and `Shutdown`. Final cleanup follows Unreal's native module shutdown order. Use ordinary C++ objects for state owned by each consumer.

  A generated bootstrap starts selected dependencies in order for each target. Manual module loads and explicit plugin mounts now prepare their runtime dependencies automatically on the game thread. Consumers that can start before the bootstrap still need `uapkg::StartRuntimes()`. Startup warnings identify the consumer, phase and missing package versions.

  Runtime shards now default to `Core` alone. uapkg adds `CoreUObject` privately for private reflection and publicly for public reflection. If your shard relied on the previous defaults, declare `Engine` or any other required modules in `build`, including `CoreUObject` for a runtime that uses existing UObject types without declaring reflected types of its own.

  Runtimes with `src/lifecycle.cpp` can guard operations with `UAPKG_REQUIRE_STARTED()` or `UAPKG_REQUIRE_ENGINE_READY(fallback)`. Each version waits for guarded calls to finish before releasing resources, including in Shipping. Logging builds report premature calls, constructor context when available and stalled shutdown.

  Unreal's module manager now loads each resolved runtime once, including ordinary C++ runtimes without lifecycle callbacks. The runtime stays loaded until application shutdown, even when its last consumer unloads. Before unloading a plugin, finish its work, disconnect callbacks and ensure their stored delegates can be destroyed safely. Dynamically unloading the generated runtime itself remains unsupported.

  On supported Win64 Editor builds with MSVC, generated runtime DLLs get stable image versions so Live Coding can tell similar modules apart. The build rules respect explicit linker settings, and the Editor warns if two runtime DLLs still have the same Live Coding identity. Unchanged syncs preserve the assigned versions.

- [`639fe30`](https://github.com/uapkg/uapkg/commit/639fe30eaf370673ea1e250bb2eeb95860dd72f6) - Declare plugins and shards together in `dependencies`. The CLI detects package kinds from registry, Git, workspace and local sources. All consumers resolve the same declarations. This removes the standalone `shards` and `devDependencies` sections and the `add --dev` option. Use Unreal build rules for target-specific code, including tests shipped with a package.

  Honor plugin `peerDependencies` from registry and Git packages as well as local checkouts. uapkg installs a compatible peer when needed, records the dependency in the lockfile and reports incompatible plugin versions during resolution.

## 1.11.2

### Patch Changes

- [`7cdb6d4`](https://github.com/uapkg/uapkg/commit/7cdb6d4158d63d9a97444ad71aea70041ad9893b) - Shard packages now require `shardType` to be `embedded` or `runtime`. Choose it with `uapkg init --kind shard --shard-type <type>`. Both use `include/shard.h`, `src/` and type-checked `build` settings. Use `UAPKG_EMBEDDED` or `UAPKG_RUNTIME` and call functions directly through the package namespace.

  Runtime modules can compile their own embedded dependencies. Each resolved embedded instance is compiled once per owning module, even through multiple paths. Split mixed packages into separate shards with an explicit dependency, then regenerate the bindings with `uapkg install`.

## 1.11.1

### Patch Changes

- [`720af9e`](https://github.com/uapkg/uapkg/commit/720af9e1c9f2d70ec295682ece1e31d09b13389e) - C++ shards can share state across Unreal modules. Each resolved runtime gets a separate project module, so a disabled plugin's runtime can stay out of the build. Shared implementations can call other shared runtimes and declare public and private Unreal module dependencies.

  Shared APIs always live under `::shared`, including on shared-only shards. Use `uapkg::pkg::common::shared::GetRegistry()` in a module and `deps::pkg::common::shared::GetRegistry()` in a dependent shard or runtime. Update existing shared-only calls, run `uapkg install` in the host project and rebuild Unreal targets. Metadata stays at package level. Reserve `shared`, `deps`, `package` and `version` inside each shard namespace. These names remain valid package names.

  Local shared runtimes keep the same Unreal module and DLL names when you add or remove a private implementation or edit build settings. Run `uapkg install` to refresh the lockfile and bindings. Existing local runtimes get new names once on upgrade. If Unreal retains an old entry, clean and rebuild the Editor target.

  Use `UAPKG_PRIVATE`, `UAPKG_SHARED` and `UAPKG_EXPORT` to author shards. Generated C++ bindings expose package names and versions for the shard and its dependencies. Shared runtimes can select static and dynamic Unreal modules and private definitions by target, configuration, platform, editor support and development automation tests.

  Unscoped and scoped shard dependencies use separate C++ namespaces. For example, `acme` and `@acme/common` are available as `uapkg::pkg::acme` and `uapkg::org::acme::common` in modules and as `deps::pkg::acme` and `deps::org::acme::common` in other shards. Set `alias` for a consumer-specific shortcut. Keep using the original package name in includes and module rules.

  Package and scope names now allow single interior hyphens only. Update names with repeated or trailing hyphens, then run `uapkg install` to refresh the bindings.

  Use `uapkg list --shards` and `uapkg why <name> --runtime` to inspect resolved versions and their consumers offline, including in JSON and by workspace.

  Select multiple shards with `Uapkg.AddShards`. Private and mixed shards can request private or dynamically loaded Unreal modules through `consumer`, with optional target conditions.

  Run `uapkg sync` after adding, moving or deleting C++ sources. It refreshes bindings, shared modules and IDE navigation from the installed graph offline. Unreal build rules report stale source lists when evaluated. Generated wrappers identify their source package, and `uapkg why UapkgRt_<id>` traces a generated module to its shard and consumers.

  Shared runtimes support registry and Git packages, local checkouts, workspaces, catalogs, overrides, links and patches. Run `uapkg install` in the host project to refresh generated bindings. Ignore `/Source/UapkgShardRuntime/` for standard installs or commit it with a vendored snapshot for offline builds. The build map records direct dependencies once to reduce memory use in deep graphs.

## 1.11.0

### Minor Changes

- [`9c490ef`](https://github.com/uapkg/uapkg/commit/9c490ef81e76c4e8782733ab5f1b6f2e9d3a470f) - Improve Rider navigation and completion for Unreal shards with short, per-module paths to the original source. Installs preserve unchanged views and fall back to native bindings when the index cannot be created. Ignore `/Source/UapkgIndex` in Git or set `install.shardIndexing` to `false` and reinstall to disable indexing.

  Set `"vendor": true` in a project manifest to commit managed sources and portable Unreal bindings. Teammates can build directly from a checkout. With an installed CLI, `uapkg vendor verify` checks the snapshot offline and `--index` regenerates local navigation.

  The launcher runs `uapkg vendor verify` and `uapkg vendor verify --index` offline using an already installed CLI, without attempting a download.

  Recover missing installation receipts from verified locked packages and patches. Keep new forced-switch backups in `.uapkg/preserved/` outside temporary state. Directory links prefer relative symlinks and fall back to Windows junctions when needed.

## 1.10.2

### Patch Changes

- [`fef3a2d`](https://github.com/uapkg/uapkg/commit/fef3a2d883d7606a071aaaa2b00d441ab6204fcb) - Add C++ shards with per-module state, nested dependency resolution, and support for multiple versions within a single Unreal module. `uapkg add` detects shards from registry package records and local manifests. Registry records without `kind` default to plugins. Use `--shard` for Git shards or to require a shard explicitly. The CLI installs registry and Git shards under `Plugins/uapkg/.shards/<name>/<version>-<short-id>/` by default and generates project-specific build bindings.

  Declare permanent local plugin and shard checkouts with `local:`. Frozen installs verify resolution metadata while allowing local source edits. Temporary project overrides now use `link:` or the `link` field. Rename existing `overrides.<name>.local` entries to `link`.

  Use project overrides for both plugins and shards. Match a package name, version range, or exact version to select a registry release, Git source, custom path, or development checkout. Explicit replacements outside a consumer's range produce a warning. Pin, link and patch shards from the CLI, including individual versions of a nested shard.

  The launcher recognizes shard manifests when locating the enclosing project's CLI version.

- [`fef3a2d`](https://github.com/uapkg/uapkg/commit/fef3a2d883d7606a071aaaa2b00d441ab6204fcb) - Develop project-owned plugins and shards together with root `workspaces`, explicit `workspace:` dependencies, and shared default and named `catalog:` entries. Install the project's and member plugins' development dependencies with one version 5 lockfile. Workspace membership leaves the project's Unreal plugin enablement unchanged.

  Use `--workspace <name>` to edit, inspect, run or pack a member. Use `--workspaces` to report, update or run scripts across members. Packing converts references into portable declarations in the archive and preserves the source manifest. The launcher recognizes the new workspace options.

## 1.10.1

### Patch Changes

- [`9ec329e`](https://github.com/uapkg/uapkg/commit/9ec329ea2e61fde84b55afec0e0fba7e92623810) - uapkg now installs registry and Git dependencies in `Plugins/uapkg/<package>` by default.
  Direct and transitive dependencies share this directory, so you can add `/Plugins/uapkg/`
  to your project's `.gitignore`.

  Explicit project paths still take precedence. Existing installations are not moved automatically.
  To keep a plugin in `Plugins/mesh`, set `"path": "Plugins/mesh"` on its dependency in the project's `uapkg.json`.

## 1.10.0

### Minor Changes

- [`be37a48`](https://github.com/uapkg/uapkg/commit/be37a480dd3f0705ff8e84c9459d5c2adb7b61ea) - Define reusable commands in the top-level `scripts` map of a project or plugin's `uapkg.json`.
  For example, add `"scripts": { "test": "node ./scripts/test.mjs" }` and run `uapkg run test`.
  Use `uapkg run` to list the scripts in the nearest manifest.

  - From inside a plugin, `uapkg run test` selects the plugin's script. Use `uapkg run test --project` to run the enclosing game's script with the game's configuration.
  - Use `uapkg run test --if-present` in CI to skip a missing script. A missing or invalid manifest still fails, and uapkg preserves the script's exit code.
  - Preview the command, arguments, shell, and working directory with `uapkg run test --dry-run`. Add `--json` to a listing or preview for machine-readable output. To pass a flag to the script itself, use `uapkg run test -- --json`.

  Scripts run from the selected manifest's directory using `exec.shell` and inherit your environment and terminal streams.
  `INIT_CWD` records where you invoked uapkg. Scripts can also read `UAPKG_PACKAGE_NAME`, `UAPKG_PACKAGE_VERSION`, `UAPKG_PACKAGE_KIND`, `UAPKG_PACKAGE_JSON`, and `UAPKG_SCRIPT_NAME`.

## 1.9.8

### Patch Changes

- [`b6b3795`](https://github.com/uapkg/uapkg/commit/b6b3795b972432018396d7cfcfc50958571c2a0d) - Resolve CLI `latest` requests against the signed release index and the configured minimum release age, including first installation and repeated launcher setup. The launcher explains cooldown selections on stdout when routine notices are enabled. Use `--min-release-age=0` to bypass the cooldown for one command, or supply a duration such as `12h` to override the release age for both CLI and package selection.

## 1.9.7

## 1.9.6

### Patch Changes

- [`07d52c5`](https://github.com/uapkg/uapkg/commit/07d52c5207f22a862fc6cae84e5857fe947d2860) - Write lockfile-sync reports to the active user profile, print the report path on failure, and retain the 100 most recent reports across projects. Store workspace locks and integration recovery records under the Git-ignored `.uapkg/state/` directory.

  Keep integration ownership in the shareable `.uapkg/integration-ownership.json` file and lifecycle work directories under `.uapkg/state/`. Extract packages in the system temporary directory and recover interrupted workspace updates using staged files and backups under `.uapkg/state/transactions/`.

- [`1b4f84e`](https://github.com/uapkg/uapkg/commit/1b4f84e1b16779f77576e98501577111017847eb) - When `install`, `add`, `update`, or `remove` fails because a patch is unused or conflicts with upstream files, the error hint names the flag that lets you continue for that run.

  - `--allow-unused-patches` skips declarations whose package is absent or resolves to a different version or Git commit. For example, `uapkg update mesh-tools@1.5.0 --allow-unused-patches` can install 1.5.0 while you port a patch for 1.4.2.
  - `--ignore-patch-failures` installs the verified upstream plugin if a matching patch conflicts with its files. uapkg discards all edits from that patch, including edits to files that succeeded before the conflict.

  Both options report skipped patches in text and JSON output. The lockfile records only applied patches. The declaration and patch file stay in the project, and the next ordinary install checks them again. Missing patch files, invalid patch metadata, and source verification errors still fail the command. A frozen install rejects both options.

## 1.9.5

### Patch Changes

- [`d910a1c`](https://github.com/uapkg/uapkg/commit/d910a1c44f454f7a766e3aa693853455fab0f3e7) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Build the standalone CLI with Node.js 26.14.0 so Linux single-executable builds can load both the machine-ID and credential-store addons.
  Require the single executable to pass qualification on every supported platform before publishing a native CLI release.
- Updated dependencies []:
  - @uapkg/client@1.9.5
  - @uapkg/common@1.9.5
  - @uapkg/common-schema@1.9.5
  - @uapkg/config@1.9.5
  - @uapkg/diagnostics@1.9.5
  - @uapkg/diagnostics-format@1.9.5
  - @uapkg/engine-discovery@1.9.5
  - @uapkg/installer@1.9.5
  - @uapkg/integration@1.9.5
  - @uapkg/lifecycle@1.9.5
  - @uapkg/log@1.9.5
  - @uapkg/node-version-manager@1.9.5
  - @uapkg/pack@1.9.5
  - @uapkg/package-claims@1.9.5
  - @uapkg/package-manifest@1.9.5
  - @uapkg/package-manifest-schema@1.9.5
  - @uapkg/registry-core@1.9.5
  - @uapkg/registry-schema@1.9.5
  - @uapkg/session@1.9.5

## 1.9.4

### Patch Changes

- [`2b7a46a`](https://github.com/uapkg/uapkg/commit/2b7a46a94d5b59489bb50dada7868f8ef085ee5e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Review unsaved text edits with `uapkg patch status <package> --diff`. Patch include and exclude filters accept plugin-relative files, directories, and glob patterns with either path separator.

  Link commands and their previews report when Git tracks files under the plugin install path and explain when to unlink before staging changes.

- [`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Preview the effects of forcing a blocked plugin switch or patch operation on the first dry run. Link a plugin by its folder when its manifest supplies the package name. Use file, folder, or glob filters with `patch remove` to remove individual entries from a saved patch.

- Updated dependencies [[`2b7a46a`](https://github.com/uapkg/uapkg/commit/2b7a46a94d5b59489bb50dada7868f8ef085ee5e), [`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da)]:
  - @uapkg/installer@1.9.4
  - @uapkg/package-manifest@1.9.4
  - @uapkg/diagnostics@1.9.4
  - @uapkg/diagnostics-format@1.9.4
  - @uapkg/client@1.9.4
  - @uapkg/common@1.9.4
  - @uapkg/common-schema@1.9.4
  - @uapkg/config@1.9.4
  - @uapkg/engine-discovery@1.9.4
  - @uapkg/integration@1.9.4
  - @uapkg/lifecycle@1.9.4
  - @uapkg/log@1.9.4
  - @uapkg/node-version-manager@1.9.4
  - @uapkg/pack@1.9.4
  - @uapkg/package-claims@1.9.4
  - @uapkg/package-manifest-schema@1.9.4
  - @uapkg/registry-core@1.9.4
  - @uapkg/registry-schema@1.9.4
  - @uapkg/session@1.9.4

## 1.9.3

### Patch Changes

- [`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Link project dependencies to plugin folders on your computer and save reproducible patches for registry and Git plugins. Link and unlink reconcile the project manifest and lockfile. Unlink reinstalls the dependency with the project's current patch. Retry a switch with `--force` to discard unsaved edits in the installed plugin or replace a recognized copy. uapkg preserves other plugins at the install path and automatically excludes generated project state from Git.

  `uapkg list` and `uapkg patch status` show where a project link points. Forced switches identify the plugin they preserve. Patch updates report saved and skipped edits and add a Git attributes rule when needed to preserve the patch's exact bytes.

  Repair a recorded link with `uapkg link <package>`, review a saved diff with `uapkg patch show <package>`, and remove it with `uapkg patch remove <package>`. Link and patch reports group new build output separately from plugin edits. Frozen installs list all local overrides that need to be unlinked.

  Preview a link or unlink with `--dry-run`, including which files a forced switch would discard or keep. New patches choose an available filename automatically. Patch previews show the size of selected binary changes, the complete patch size, and any Git attributes edit needed to save it.

- Updated dependencies [[`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a)]:
  - @uapkg/common@1.9.3
  - @uapkg/installer@1.9.3
  - @uapkg/integration@1.9.3
  - @uapkg/package-manifest@1.9.3
  - @uapkg/package-manifest-schema@1.9.3
  - @uapkg/lifecycle@1.9.3
  - @uapkg/pack@1.9.3
  - @uapkg/package-claims@1.9.3
  - @uapkg/client@1.9.3
  - @uapkg/common-schema@1.9.3
  - @uapkg/config@1.9.3
  - @uapkg/diagnostics@1.9.3
  - @uapkg/diagnostics-format@1.9.3
  - @uapkg/engine-discovery@1.9.3
  - @uapkg/log@1.9.3
  - @uapkg/node-version-manager@1.9.3
  - @uapkg/registry-core@1.9.3
  - @uapkg/registry-schema@1.9.3
  - @uapkg/session@1.9.3

## 1.9.2

### Patch Changes

- Reject plugin manifests that declare project dependency overrides during packing, publication, and installation.

- Updated dependencies [[`bb47d1e`](https://github.com/uapkg/uapkg/commit/bb47d1eca3af496f7be8826b7576931ebacf605d)]:
  - @uapkg/package-manifest-schema@1.9.2
  - @uapkg/pack@1.9.2
  - @uapkg/package-claims@1.9.2
  - @uapkg/client@1.9.2
  - @uapkg/common@1.9.2
  - @uapkg/common-schema@1.9.2
  - @uapkg/config@1.9.2
  - @uapkg/diagnostics@1.9.2
  - @uapkg/diagnostics-format@1.9.2
  - @uapkg/engine-discovery@1.9.2
  - @uapkg/installer@1.9.2
  - @uapkg/integration@1.9.2
  - @uapkg/lifecycle@1.9.2
  - @uapkg/log@1.9.2
  - @uapkg/node-version-manager@1.9.2
  - @uapkg/package-manifest@1.9.2
  - @uapkg/registry-core@1.9.2
  - @uapkg/registry-schema@1.9.2
  - @uapkg/session@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/package-manifest-schema@1.9.1
  - @uapkg/package-manifest@1.9.1
  - @uapkg/client@1.9.1
  - @uapkg/common@1.9.1
  - @uapkg/common-schema@1.9.1
  - @uapkg/config@1.9.1
  - @uapkg/diagnostics@1.9.1
  - @uapkg/diagnostics-format@1.9.1
  - @uapkg/engine-discovery@1.9.1
  - @uapkg/installer@1.9.1
  - @uapkg/integration@1.9.1
  - @uapkg/lifecycle@1.9.1
  - @uapkg/log@1.9.1
  - @uapkg/node-version-manager@1.9.1
  - @uapkg/pack@1.9.1
  - @uapkg/package-claims@1.9.1
  - @uapkg/registry-core@1.9.1
  - @uapkg/registry-schema@1.9.1
  - @uapkg/session@1.9.1

## 1.9.0

### Minor Changes

- Install Unreal plugins from Git URLs, branches, and monorepo folders. Pin Git revisions in the lockfile, support plain Unreal plugins, and protect local edits during updates and removal. Add Git dependency declarations to the publishing and registry contracts.

### Patch Changes

- Updated dependencies []:
  - @uapkg/client@1.9.0
  - @uapkg/common@1.9.0
  - @uapkg/common-schema@1.9.0
  - @uapkg/config@1.9.0
  - @uapkg/diagnostics@1.9.0
  - @uapkg/diagnostics-format@1.9.0
  - @uapkg/engine-discovery@1.9.0
  - @uapkg/installer@1.9.0
  - @uapkg/integration@1.9.0
  - @uapkg/lifecycle@1.9.0
  - @uapkg/log@1.9.0
  - @uapkg/node-version-manager@1.9.0
  - @uapkg/pack@1.9.0
  - @uapkg/package-claims@1.9.0
  - @uapkg/package-manifest@1.9.0
  - @uapkg/package-manifest-schema@1.9.0
  - @uapkg/registry-core@1.9.0
  - @uapkg/registry-schema@1.9.0
  - @uapkg/session@1.9.0

## 1.8.3

### Patch Changes

- [`f627896`](https://github.com/uapkg/uapkg/commit/f6278969dcfb0b1d46835e074cbcc5e414e79f6f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Discover the Unreal Engine associated with a project and report its version and branch, or a discovery outcome, once per CLI telemetry session.

- Updated dependencies [[`f627896`](https://github.com/uapkg/uapkg/commit/f6278969dcfb0b1d46835e074cbcc5e414e79f6f)]:
  - @uapkg/engine-discovery@1.8.3
  - @uapkg/client@1.8.3
  - @uapkg/session@1.8.3
  - @uapkg/installer@1.8.3
  - @uapkg/common@1.8.3
  - @uapkg/common-schema@1.8.3
  - @uapkg/config@1.8.3
  - @uapkg/diagnostics@1.8.3
  - @uapkg/diagnostics-format@1.8.3
  - @uapkg/integration@1.8.3
  - @uapkg/lifecycle@1.8.3
  - @uapkg/log@1.8.3
  - @uapkg/node-version-manager@1.8.3
  - @uapkg/pack@1.8.3
  - @uapkg/package-claims@1.8.3
  - @uapkg/package-manifest@1.8.3
  - @uapkg/package-manifest-schema@1.8.3
  - @uapkg/registry-core@1.8.3
  - @uapkg/registry-schema@1.8.3

## 1.8.2

### Patch Changes

- [`88bfd99`](https://github.com/uapkg/uapkg/commit/88bfd99ceffe3733cbb3d5c63116a802dbeee7c9) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - The launcher now writes routine update progress and notices to stdout. The CLI repeats update notices on stdout at normal exit. Errors and warnings about yanked or quarantined releases go to stderr.

- [`48d3666`](https://github.com/uapkg/uapkg/commit/48d36662009c934c91edbda3c5a4e1d7b15f7ed9) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Skip optional updates and routine notices for commands such as `--version`, `--json`, and frozen installs. Ordinary commands report slow checks, downloads, and update results on stdout, including in CI and pipes. Automatic checks and downloads share a 60-second network budget. Explicit updates and pinned CLI installs use longer download deadlines.

- Updated dependencies [[`afacf96`](https://github.com/uapkg/uapkg/commit/afacf96460a0ca1f7a5fc1a1538a6e95a5f1a373)]:
  - @uapkg/session@1.8.2
  - @uapkg/client@1.8.2
  - @uapkg/common@1.8.2
  - @uapkg/common-schema@1.8.2
  - @uapkg/config@1.8.2
  - @uapkg/diagnostics@1.8.2
  - @uapkg/diagnostics-format@1.8.2
  - @uapkg/installer@1.8.2
  - @uapkg/integration@1.8.2
  - @uapkg/lifecycle@1.8.2
  - @uapkg/log@1.8.2
  - @uapkg/node-version-manager@1.8.2
  - @uapkg/pack@1.8.2
  - @uapkg/package-claims@1.8.2
  - @uapkg/package-manifest@1.8.2
  - @uapkg/package-manifest-schema@1.8.2
  - @uapkg/registry-core@1.8.2
  - @uapkg/registry-schema@1.8.2

## 1.8.1

### Patch Changes

- [`8e454cc`](https://github.com/uapkg/uapkg/commit/8e454cc688cde688e28a5c30527fcdbe893ebb62) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Honor registry telemetry cooldowns across CLI invocations and discard unsent batches after a rate limit. Sessions above 95 KiB report their event count and size, along with any crash.

  Store session batches and cooldowns under `sessions/` in the active CLI profile.

- Updated dependencies [[`8e454cc`](https://github.com/uapkg/uapkg/commit/8e454cc688cde688e28a5c30527fcdbe893ebb62)]:
  - @uapkg/session@1.8.1
  - @uapkg/client@1.8.1
  - @uapkg/common@1.8.1
  - @uapkg/common-schema@1.8.1
  - @uapkg/config@1.8.1
  - @uapkg/diagnostics@1.8.1
  - @uapkg/diagnostics-format@1.8.1
  - @uapkg/installer@1.8.1
  - @uapkg/integration@1.8.1
  - @uapkg/lifecycle@1.8.1
  - @uapkg/log@1.8.1
  - @uapkg/node-version-manager@1.8.1
  - @uapkg/pack@1.8.1
  - @uapkg/package-claims@1.8.1
  - @uapkg/package-manifest@1.8.1
  - @uapkg/package-manifest-schema@1.8.1
  - @uapkg/registry-core@1.8.1
  - @uapkg/registry-schema@1.8.1

## 1.8.0

### Minor Changes

- [`9ab2883`](https://github.com/uapkg/uapkg/commit/9ab288386ed034d31c41908e7955594a7a33fb70) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Report command timings, failures, verified package downloads, and successful installations in background batches to the UAPKG registry. Reporting is enabled by default. Set `telemetry` to `false` in global or project configuration, or set `UAPKG_NO_TELEMETRY=1` to disable it. The CLI can exit while a batch is in flight.

### Patch Changes

- Updated dependencies [[`9ab2883`](https://github.com/uapkg/uapkg/commit/9ab288386ed034d31c41908e7955594a7a33fb70)]:
  - @uapkg/client@1.8.0
  - @uapkg/session@1.8.0
  - @uapkg/config@1.8.0
  - @uapkg/installer@1.8.0
  - @uapkg/common@1.8.0
  - @uapkg/common-schema@1.8.0
  - @uapkg/diagnostics@1.8.0
  - @uapkg/diagnostics-format@1.8.0
  - @uapkg/integration@1.8.0
  - @uapkg/lifecycle@1.8.0
  - @uapkg/log@1.8.0
  - @uapkg/node-version-manager@1.8.0
  - @uapkg/pack@1.8.0
  - @uapkg/package-claims@1.8.0
  - @uapkg/package-manifest@1.8.0
  - @uapkg/package-manifest-schema@1.8.0
  - @uapkg/registry-core@1.8.0
  - @uapkg/registry-schema@1.8.0

## 1.7.6

### Patch Changes

- [`260a6c1`](https://github.com/uapkg/uapkg/commit/260a6c1b175d7ca9c8fe070fa7a651f2de23968f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Include a CycloneDX dependency inventory in CLI tarballs.
  Print the launcher's embedded Cargo dependency inventory with `uapkg launcher --license`, including when offline.

- [`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Show the configured registry name when a package lookup fails or registry metadata is invalid. When an update targets a package missing from `uapkg.json`, identify the missing project dependency.

- [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add exact-release permissions for plugin lifecycle scripts and Unreal host integration. Install direct native plugin references, run approved hooks from verified package bytes, and reconcile owned workspace edits across installs and removals. Package authors can generate files during prepack and pin a Node runtime. Pass offline mode through the launcher for lifecycle runtime selection.

  Commands that accept `--registry` use the `default` alias when the option is omitted. If the default registry contains the package and `uapkg.json` names another registry for it, the CLI lists the aliases to choose from.

  Managed Node runtimes refresh release keys from the official Node.js key repository and cache them for offline signature verification. A CLI with this updater can recognize newly authorized signers and revocations without a new UAPKG release.

  Parse Unreal C# rules when applying host integrations. Resolve inherited project targets, honor conditional compilation and using directive order, and give each package's constructor statements a separate local scope.

- Updated dependencies [[`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79), [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e)]:
  - @uapkg/diagnostics@1.7.6
  - @uapkg/diagnostics-format@1.7.6
  - @uapkg/installer@1.7.6
  - @uapkg/registry-core@1.7.6
  - @uapkg/integration@1.7.6
  - @uapkg/lifecycle@1.7.6
  - @uapkg/node-version-manager@1.7.6
  - @uapkg/common@1.7.6
  - @uapkg/common-schema@1.7.6
  - @uapkg/config@1.7.6
  - @uapkg/log@1.7.6
  - @uapkg/pack@1.7.6
  - @uapkg/package-claims@1.7.6
  - @uapkg/package-manifest@1.7.6
  - @uapkg/package-manifest-schema@1.7.6
  - @uapkg/registry-schema@1.7.6

## 1.7.5

### Patch Changes

- [`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Apply the configured minimum release age when adding a new plugin and its dependencies. A bare `uapkg add` saves the highest eligible stable version that works with the project and reports any newer compatible release held back by age.

  Set `packages.resolution.applyReleaseAgeToNewPackages` to `false` to opt out for newly added plugins and their exclusively new dependencies. Use `--ignore-release-age` to bypass the cooldown for a single command.

- Updated dependencies [[`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4)]:
  - @uapkg/config@1.7.5
  - @uapkg/diagnostics@1.7.5
  - @uapkg/package-manifest@1.7.5
  - @uapkg/common@1.7.5
  - @uapkg/common-schema@1.7.5
  - @uapkg/diagnostics-format@1.7.5
  - @uapkg/installer@1.7.5
  - @uapkg/log@1.7.5
  - @uapkg/pack@1.7.5
  - @uapkg/package-claims@1.7.5
  - @uapkg/package-manifest-schema@1.7.5
  - @uapkg/registry-core@1.7.5
  - @uapkg/registry-schema@1.7.5

## 1.7.4

### Patch Changes

- [`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Apply a configurable minimum release age to implicit plugin resolution and updates. The default is three days. Preserve compatible lockfile entries, support recursive targeted updates, and report releases held back by the cooldown. Registry package versions now require a publication timestamp in Unix seconds.

  Finish CLI progress reporting when an installation completes or fails, and stage extracted plugins on the project volume so installs work across Windows drives.

- Updated dependencies [[`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f)]:
  - @uapkg/common@1.7.4
  - @uapkg/config@1.7.4
  - @uapkg/diagnostics@1.7.4
  - @uapkg/installer@1.7.4
  - @uapkg/package-manifest@1.7.4
  - @uapkg/registry-core@1.7.4
  - @uapkg/registry-schema@1.7.4
  - @uapkg/common-schema@1.7.4
  - @uapkg/diagnostics-format@1.7.4
  - @uapkg/log@1.7.4
  - @uapkg/pack@1.7.4
  - @uapkg/package-claims@1.7.4
  - @uapkg/package-manifest-schema@1.7.4

## 1.7.3

### Patch Changes

- Updated dependencies [[`eecaa09`](https://github.com/uapkg/uapkg/commit/eecaa09596826befc9be26196306bda7eca49663)]:
  - @uapkg/config@1.7.3
  - @uapkg/common-schema@1.7.3
  - @uapkg/common@1.7.3
  - @uapkg/diagnostics@1.7.3
  - @uapkg/diagnostics-format@1.7.3
  - @uapkg/installer@1.7.3
  - @uapkg/log@1.7.3
  - @uapkg/pack@1.7.3
  - @uapkg/package-claims@1.7.3
  - @uapkg/package-manifest@1.7.3
  - @uapkg/package-manifest-schema@1.7.3
  - @uapkg/registry-core@1.7.3
  - @uapkg/registry-schema@1.7.3

## 1.7.2

### Patch Changes

- [`19e0f72`](https://github.com/uapkg/uapkg/commit/19e0f729fc99a483539108bdc25a691fdafb13bf) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Label development banners by component: add a dark red launcher banner and retain
  the CLI's blue banner with a CLI label.

- [`b193d96`](https://github.com/uapkg/uapkg/commit/b193d960c1a12703699904e69c18cdf0acd6e6ad) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Resolve launcher settings through normal global, intermediary, and local config
  layers using a read-only native resolver and a schema generated from
  `@uapkg/config`. Ignore invalid launcher overrides with source-aware warnings,
  preserve valid fallback values, and expose accepted and ignored config traces.
- Updated dependencies []:
  - @uapkg/common@1.7.2
  - @uapkg/common-schema@1.7.2
  - @uapkg/config@1.7.2
  - @uapkg/diagnostics@1.7.2
  - @uapkg/diagnostics-format@1.7.2
  - @uapkg/installer@1.7.2
  - @uapkg/log@1.7.2
  - @uapkg/pack@1.7.2
  - @uapkg/package-claims@1.7.2
  - @uapkg/package-manifest@1.7.2
  - @uapkg/package-manifest-schema@1.7.2
  - @uapkg/registry-core@1.7.2
  - @uapkg/registry-schema@1.7.2

## 1.7.1

### Patch Changes

- [`88a9296`](https://github.com/uapkg/uapkg/commit/88a92963fcb4f2055ffa6c6b85c5817c95fdcd74) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add global preferences for automatic launcher and CLI updates. Print launcher notices after command output with a blank line before the footer.

- Updated dependencies [[`88a9296`](https://github.com/uapkg/uapkg/commit/88a92963fcb4f2055ffa6c6b85c5817c95fdcd74)]:
  - @uapkg/config@1.7.1
  - @uapkg/common@1.7.1
  - @uapkg/common-schema@1.7.1
  - @uapkg/diagnostics@1.7.1
  - @uapkg/diagnostics-format@1.7.1
  - @uapkg/installer@1.7.1
  - @uapkg/log@1.7.1
  - @uapkg/pack@1.7.1
  - @uapkg/package-claims@1.7.1
  - @uapkg/package-manifest@1.7.1
  - @uapkg/package-manifest-schema@1.7.1
  - @uapkg/registry-core@1.7.1
  - @uapkg/registry-schema@1.7.1

## 1.7.0

### Minor Changes

- [`cfe8d3b`](https://github.com/uapkg/uapkg/commit/cfe8d3b49364d3c06e8988cb87fca704c0abb13e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add standalone Alpine Linux x64 support using official prebuilt Node binaries,
  and rename Windows distribution targets to `win-x64` and `win-arm64`.
  Historical archives and signed release records retain their original names.

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.0
  - @uapkg/common-schema@1.7.0
  - @uapkg/config@1.7.0
  - @uapkg/diagnostics@1.7.0
  - @uapkg/diagnostics-format@1.7.0
  - @uapkg/installer@1.7.0
  - @uapkg/log@1.7.0
  - @uapkg/pack@1.7.0
  - @uapkg/package-claims@1.7.0
  - @uapkg/package-manifest@1.7.0
  - @uapkg/package-manifest-schema@1.7.0
  - @uapkg/registry-core@1.7.0
  - @uapkg/registry-schema@1.7.0

## 1.6.0

### Minor Changes

- Install and update native CLI and launcher versions through independent signed release catalogs. Keep npm library publication, remove the npm launcher provider, and support explicit version-scoped preview aliases and published preview replacements.

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.6.0
  - @uapkg/common-schema@1.6.0
  - @uapkg/config@1.6.0
  - @uapkg/diagnostics@1.6.0
  - @uapkg/diagnostics-format@1.6.0
  - @uapkg/installer@1.6.0
  - @uapkg/log@1.6.0
  - @uapkg/pack@1.6.0
  - @uapkg/package-claims@1.6.0
  - @uapkg/package-manifest@1.6.0
  - @uapkg/package-manifest-schema@1.6.0
  - @uapkg/registry-core@1.6.0
  - @uapkg/registry-schema@1.6.0

## 1.5.1

### Patch Changes

- [`627762b`](https://github.com/uapkg/uapkg/commit/627762b1a8986122d2389b7071f82f2d76ff1d4a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Wait for npm publication to become visible before attaching signed native release
  assets, and report a failure if publication remains unavailable.
- Updated dependencies []:
  - @uapkg/common@1.5.1
  - @uapkg/common-schema@1.5.1
  - @uapkg/config@1.5.1
  - @uapkg/diagnostics@1.5.1
  - @uapkg/diagnostics-format@1.5.1
  - @uapkg/installer@1.5.1
  - @uapkg/log@1.5.1
  - @uapkg/pack@1.5.1
  - @uapkg/package-claims@1.5.1
  - @uapkg/package-manifest@1.5.1
  - @uapkg/package-manifest-schema@1.5.1
  - @uapkg/registry-core@1.5.1
  - @uapkg/registry-schema@1.5.1

## 1.5.0

### Minor Changes

- [`9315a6f`](https://github.com/uapkg/uapkg/commit/9315a6fd6f7d56723563dc45c22f278a464aa8f5) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Move the `uapkg` command to a native Rust launcher with exact game-project CLI
  pins, isolated version caches, GitHub and npm engine sources, and explicit
  installation-aware launcher updates. The npm CLI package no longer registers a
  command. New game project manifests record their CLI version automatically.

  Add `uapkg --debug-info` for copyable system and version-selection diagnostics.

### Patch Changes

- [`8ff492a`](https://github.com/uapkg/uapkg/commit/8ff492a897ff738d15c609f148f122e00ac7e843) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Point trusted publishing recovery to package settings and keep request recovery in the CLI after removing the standalone account pages.

- Updated dependencies [[`9315a6f`](https://github.com/uapkg/uapkg/commit/9315a6fd6f7d56723563dc45c22f278a464aa8f5)]:
  - @uapkg/config@1.5.0
  - @uapkg/package-manifest-schema@1.5.0
  - @uapkg/common@1.5.0
  - @uapkg/common-schema@1.5.0
  - @uapkg/diagnostics@1.5.0
  - @uapkg/diagnostics-format@1.5.0
  - @uapkg/installer@1.5.0
  - @uapkg/log@1.5.0
  - @uapkg/pack@1.5.0
  - @uapkg/package-claims@1.5.0
  - @uapkg/package-manifest@1.5.0
  - @uapkg/registry-core@1.5.0
  - @uapkg/registry-schema@1.5.0

## 1.4.0

### Patch Changes

- Updated dependencies [ab49fc7]
  - @uapkg/registry-schema@1.4.0
  - @uapkg/common@1.4.0
  - @uapkg/common-schema@1.4.0
  - @uapkg/config@1.4.0
  - @uapkg/diagnostics@1.4.0
  - @uapkg/diagnostics-format@1.4.0
  - @uapkg/installer@1.4.0
  - @uapkg/log@1.4.0
  - @uapkg/pack@1.4.0
  - @uapkg/package-claims@1.4.0
  - @uapkg/package-manifest@1.4.0
  - @uapkg/package-manifest-schema@1.4.0
  - @uapkg/registry-core@1.4.0

## 1.3.2

### Patch Changes

- Updated dependencies [[`1ac5069`](https://github.com/MaximDevoir/uapkg/commit/1ac5069ecebae08cee60bcc52c40e5c4f948ed07)]:
  - @uapkg/common@1.3.2
  - @uapkg/common-schema@1.3.2
  - @uapkg/config@1.3.2
  - @uapkg/diagnostics@1.3.2
  - @uapkg/diagnostics-format@1.3.2
  - @uapkg/installer@1.3.2
  - @uapkg/log@1.3.2
  - @uapkg/pack@1.3.2
  - @uapkg/package-claims@1.3.2
  - @uapkg/package-manifest@1.3.2
  - @uapkg/package-manifest-schema@1.3.2
  - @uapkg/registry-core@1.3.2
  - @uapkg/registry-schema@1.3.2

## 1.3.1

### Patch Changes

- [`a464c77`](https://github.com/MaximDevoir/uapkg/commit/a464c7760c029985cfa77b73d974e6601af90c5f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Improve GitHub Actions OIDC transport and use deterministic, rerun-stable publish idempotency keys.

- [`9634804`](https://github.com/MaximDevoir/uapkg/commit/963480468e144730c674736a76d0e7bfbe500a29) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Preserve and display action-specific context from second-factor-required control-plane errors.

- [`2a0db4d`](https://github.com/MaximDevoir/uapkg/commit/2a0db4def1f31327afc7c3e511f6b6dad0510864) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Clarify UAPKG owner namespaces and render bounded request checks and terminal operational-failure diagnostics across publishing commands.

- [`aa1e603`](https://github.com/MaximDevoir/uapkg/commit/aa1e6032928cfeab7afcbce54cabf9858c10677d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Download registry artifacts through bounded, scheme-safe redirects and retain byte-stream compatibility with legacy GitHub release-asset API URLs.

- [`1b0e624`](https://github.com/MaximDevoir/uapkg/commit/1b0e624c8f78a1c496cef389838948e94f742c7f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Render synchronous publish submission failures as typed, actionable diagnostics with validated context and recovery resources.

- [`4e91556`](https://github.com/MaximDevoir/uapkg/commit/4e915567478921cdc8ce476daddb1913ab7f426a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Bind every GitHub Actions OIDC exchange and renewal to the exact trusted registry and packaged package name.

- [`2a3f4de`](https://github.com/MaximDevoir/uapkg/commit/2a3f4de35497b34d02414413bc64dafb587044a2) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Publish normalized package-claims schemas and the versioned registry metadata contract, with a shared context-aware package-registry manifest validator for public and private registries.

  Share compatible Zod instances through peer dependencies, permit private registry records and lock entries without Git trees, and fail closed on missing or unsupported registry metadata and public records missing required Git provenance.

  Represent common-schema brands with JSON Schema-compatible type-only branding, expose package-name constraints on claims record keys, and reject non-canonical prefixed package versions.

- [`834ae65`](https://github.com/MaximDevoir/uapkg/commit/834ae656ed7d20f669a1fb40905d10e43f1b1579) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Describe trusted-publisher authorization using the canonical repository, exact workflow path, and optional GitHub Environment without obsolete event or ref guidance.

- [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Internal migration to Vite+

- Updated dependencies [[`2a0db4d`](https://github.com/MaximDevoir/uapkg/commit/2a0db4def1f31327afc7c3e511f6b6dad0510864), [`aa1e603`](https://github.com/MaximDevoir/uapkg/commit/aa1e6032928cfeab7afcbce54cabf9858c10677d), [`1b0e624`](https://github.com/MaximDevoir/uapkg/commit/1b0e624c8f78a1c496cef389838948e94f742c7f), [`2a3f4de`](https://github.com/MaximDevoir/uapkg/commit/2a3f4de35497b34d02414413bc64dafb587044a2), [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5)]:
  - @uapkg/diagnostics-format@1.3.1
  - @uapkg/installer@1.3.1
  - @uapkg/diagnostics@1.3.1
  - @uapkg/common-schema@1.3.1
  - @uapkg/config@1.3.1
  - @uapkg/package-claims@1.3.1
  - @uapkg/package-manifest-schema@1.3.1
  - @uapkg/registry-schema@1.3.1
  - @uapkg/registry-core@1.3.1
  - @uapkg/package-manifest@1.3.1
  - @uapkg/common@1.3.1
  - @uapkg/pack@1.3.1
  - @uapkg/log@1.3.1

## 1.3.0

### Minor Changes

- [`5d512ac`](https://github.com/MaximDevoir/uapkg/commit/5d512ac5798cbe8d6d4d0ecd2aff91f65715e446) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Scope two-factor authentication codes to the sensitive registry request that prompted for them.

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.3.0
  - @uapkg/common-schema@1.3.0
  - @uapkg/config@1.3.0
  - @uapkg/diagnostics@1.3.0
  - @uapkg/diagnostics-format@1.3.0
  - @uapkg/installer@1.3.0
  - @uapkg/log@1.3.0
  - @uapkg/pack@1.3.0
  - @uapkg/package-claims@1.3.0
  - @uapkg/package-manifest@1.3.0
  - @uapkg/package-manifest-schema@1.3.0
  - @uapkg/registry-core@1.3.0

## 1.2.0

### Minor Changes

- [`3f4fadb`](https://github.com/MaximDevoir/uapkg/commit/3f4fadbb963d78df7715a5b48350e25dff81575c) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Move publishing and installation to the artifact-first v1 model.

  `uapkg publish` now observes the exact release artifact (fresh download or `--asset-path`), reads the packaged `uapkg.json` claims from it, and submits the observed integrity and normalized claims to the dedicated `POST /v1/registry-requests/publish` route with a persisted idempotency key, polling the new `queued → checking → accepted → ready` status vocabulary (`--manifest-path` and client-side kind selection are removed). New `uapkg yank`, `unyank`, `unpublish`, `deprecate`, and `undeprecate` commands submit the route-derived lifecycle operations.

  The new `@uapkg/package-claims` package provides the shared packaged-manifest reader, canonical-JSON claims normalization, and comparison used by both publish preflight and the installer. Installation is now verification-gated: every package must pass exact size, SHA-256, and packaged-claims comparison before activation, dependency edges are only trusted from verified parents, and installs report installed/failed/skipped outcomes instead of failing open.

  Schemas adopt the v1 contracts: scoped package names (`@scope/name`) with a shared registry path layout, exact `sha256:`-prefixed asset hashes, a normalized `private` flag on registry version records with tolerant parsing of unknown members, inherited registries expressed by omission, and a fail-closed lockfile version.

- [`2d9b24a`](https://github.com/MaximDevoir/uapkg/commit/2d9b24aa5b64f8e9fce4621f26dfbed8f700a98c) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add browser-based, DPoP-bound registry login and the control-plane publishing command set.

  Extend publish manifest coordinates and ensure forced registry refreshes bypass both freshness checks.

- [`848a0c5`](https://github.com/MaximDevoir/uapkg/commit/848a0c5d9e25aeb69b829a2fd0ca1f78016273bb) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Select the built-in registry by CLI build mode, add explicit Git-owned registry authentication and forced refresh commands, and reject credential-bearing HTTP registry URLs.

### Patch Changes

- [`ed4ab0a`](https://github.com/MaximDevoir/uapkg/commit/ed4ab0a2ade631e882dfa551db1daa7b6031d7b6) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Make CLI reauthorization atomically replace the saved registry login and report concurrent replacement conflicts.

- [`7630014`](https://github.com/MaximDevoir/uapkg/commit/763001409daae3d3c0fe6d4f9ba63f4bdc4060a4) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Handle evolving CLI OAuth scope grants with actionable reauthorization and unsupported-scope diagnostics.

- [`411b2d4`](https://github.com/MaximDevoir/uapkg/commit/411b2d4f892164fa05b778ec204e35849965c6d6) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Embed development-mode identity in CLI builds and verify production artifacts before publishing.

- [`4f2715f`](https://github.com/MaximDevoir/uapkg/commit/4f2715f109545c5296578c654f9b8493b28458e6) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Accept package-manager option separators in development build commands so production release builds receive their build-mode flag correctly.

- [`bab39b4`](https://github.com/MaximDevoir/uapkg/commit/bab39b443cafa9997de21ede11dd69f4d68c1622) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Keep CLI refresh tokens independent of the browser login session by explicitly requesting consent for offline access.

- [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Centralize CLI runtime profile selection and isolate development configuration, registry cache, and authentication files from production state.

- [`42cce65`](https://github.com/MaximDevoir/uapkg/commit/42cce65960a0e45ef800af0a4f8711b8ee92b065) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add stable field-specific `whoami` output, canonical account metadata, and shared JSON success and error reporting helpers.

- [`1eb391c`](https://github.com/MaximDevoir/uapkg/commit/1eb391c34f2d957c795b23c57d006edcdefdefc8) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Fix pnpm 11 global development linking, state detection, and published CLI restoration.

- [`ccf90b0`](https://github.com/MaximDevoir/uapkg/commit/ccf90b042c9ee2353b92ab62ff60db770345650b) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Pin development CLI authentication and control-plane requests to the isolated development environment.

- Updated dependencies [[`3f4fadb`](https://github.com/MaximDevoir/uapkg/commit/3f4fadbb963d78df7715a5b48350e25dff81575c), [`ed4ab0a`](https://github.com/MaximDevoir/uapkg/commit/ed4ab0a2ade631e882dfa551db1daa7b6031d7b6), [`2d9b24a`](https://github.com/MaximDevoir/uapkg/commit/2d9b24aa5b64f8e9fce4621f26dfbed8f700a98c), [`848a0c5`](https://github.com/MaximDevoir/uapkg/commit/848a0c5d9e25aeb69b829a2fd0ca1f78016273bb), [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f), [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f), [`42cce65`](https://github.com/MaximDevoir/uapkg/commit/42cce65960a0e45ef800af0a4f8711b8ee92b065)]:
  - @uapkg/common-schema@1.2.0
  - @uapkg/installer@1.2.0
  - @uapkg/package-claims@1.2.0
  - @uapkg/package-manifest@1.2.0
  - @uapkg/package-manifest-schema@1.2.0
  - @uapkg/registry-core@1.2.0
  - @uapkg/diagnostics@1.2.0
  - @uapkg/config@1.2.0
  - @uapkg/common@1.2.0
  - @uapkg/diagnostics-format@1.2.0
  - @uapkg/log@1.2.0
  - @uapkg/pack@1.2.0

## 1.1.10

### Patch Changes

- [`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: sync dependencies

- Updated dependencies [[`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923)]:
  - @uapkg/common@1.1.10
  - @uapkg/common-schema@1.1.10
  - @uapkg/config@1.1.10
  - @uapkg/diagnostics@1.1.10
  - @uapkg/diagnostics-format@1.1.10
  - @uapkg/installer@1.1.10
  - @uapkg/log@1.1.10
  - @uapkg/pack@1.1.10
  - @uapkg/package-manifest@1.1.10
  - @uapkg/package-manifest-schema@1.1.10
  - @uapkg/registry-core@1.1.10

## 1.1.9

### Patch Changes

- [`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: build before publish

- Updated dependencies [[`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e)]:
  - @uapkg/package-manifest-schema@1.1.9
  - @uapkg/diagnostics-format@1.1.9
  - @uapkg/package-manifest@1.1.9
  - @uapkg/common-schema@1.1.9
  - @uapkg/registry-core@1.1.9
  - @uapkg/diagnostics@1.1.9
  - @uapkg/installer@1.1.9
  - @uapkg/common@1.1.9
  - @uapkg/config@1.1.9
  - @uapkg/pack@1.1.9
  - @uapkg/log@1.1.9

## 1.1.8

### Patch Changes

- Updated dependencies [[`e2c21da`](https://github.com/MaximDevoir/uapkg/commit/e2c21dad6c2164cbf73f35038cb66b4ecbe3a949)]:
  - @uapkg/installer@1.1.8
  - @uapkg/config@1.1.8
  - @uapkg/pack@1.1.8
  - @uapkg/log@1.1.8
  - @uapkg/common@1.1.8
  - @uapkg/common-schema@1.1.8
  - @uapkg/diagnostics@1.1.8
  - @uapkg/diagnostics-format@1.1.8
  - @uapkg/package-manifest@1.1.8
  - @uapkg/package-manifest-schema@1.1.8
  - @uapkg/registry-core@1.1.8

## 1.1.7

### Patch Changes

- [`c89d066`](https://github.com/MaximDevoir/uapkg/commit/c89d066831e1add8785fe77912222f892927d389) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - ci: OIDC CI Publish Test

- Updated dependencies [[`c89d066`](https://github.com/MaximDevoir/uapkg/commit/c89d066831e1add8785fe77912222f892927d389)]:
  - @uapkg/common@1.1.7
  - @uapkg/common-schema@1.1.7
  - @uapkg/config@1.1.7
  - @uapkg/diagnostics@1.1.7
  - @uapkg/diagnostics-format@1.1.7
  - @uapkg/installer@1.1.7
  - @uapkg/log@1.1.7
  - @uapkg/pack@1.1.7
  - @uapkg/package-manifest@1.1.7
  - @uapkg/package-manifest-schema@1.1.7
  - @uapkg/registry-core@1.1.7

## 1.1.6

### Patch Changes

- [`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Finish up moving to dedicated Git repo

- [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - bump version

- Updated dependencies [[`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a), [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56)]:
  - @uapkg/package-manifest-schema@1.1.6
  - @uapkg/diagnostics-format@1.1.6
  - @uapkg/package-manifest@1.1.6
  - @uapkg/common-schema@1.1.6
  - @uapkg/registry-core@1.1.6
  - @uapkg/diagnostics@1.1.6
  - @uapkg/installer@1.1.6
  - @uapkg/common@1.1.6
  - @uapkg/config@1.1.6
  - @uapkg/pack@1.1.6
  - @uapkg/log@1.1.6

## 1.1.4

### Patch Changes

- [`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: refactor to replace `uapkg` package with `@uapkg/cli` across dependencies and services

- Updated dependencies [[`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d)]:
  - @uapkg/common@0.1.2
  - @uapkg/common-schema@0.1.2
  - @uapkg/config@0.1.2
  - @uapkg/diagnostics@0.1.2
  - @uapkg/diagnostics-format@0.1.2
  - @uapkg/installer@0.1.2
  - @uapkg/log@0.1.2
  - @uapkg/pack@0.1.2
  - @uapkg/package-manifest@0.1.2
  - @uapkg/package-manifest-schema@0.1.2
  - @uapkg/registry-core@0.1.2

## 1.1.3

### Patch Changes

- [`59a1226`](https://github.com/MaximDevoir/ATO/commit/59a1226a5a5e4d9e44495d5b8b46454a6599e001) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - feat: add `update` command and improve dependency handling

  - Introduced `update` command to synchronize lockfile and update dependencies.
  - Enhanced lockfile handling with `TOMLLockfileRepository` and `LockfileSynchronizer`.
  - Implemented safety policy enforcement for dependency updates, including drift detection and `--force` override.
  - Updated dependency resolution to include commit hashes and explicit dependency lists.
  - Refined installation logic to handle both new and existing dependencies.
  - Added tests for lockfile writing, safety policy, and updated commands.
  - Introduced `@iarna/toml` dependency for TOML handling.

- [`4d5f7cd`](https://github.com/MaximDevoir/ATO/commit/4d5f7cd51f9220cbec8867051b549613a7e004b7) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: rename to uapkg

- [`1c56e0b`](https://github.com/MaximDevoir/ATO/commit/1c56e0b0ce4ce3745c329f201d1bc3ac2fafdd00) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add postinstall framework for plugin customization in uapkg

- [`467e05c`](https://github.com/MaximDevoir/ATO/commit/467e05c737aa1ff51fc3c7750f72810673369135) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - feat: enhance project harnessing and dependency management

- [`7d9cd65`](https://github.com/MaximDevoir/ATO/commit/7d9cd65d818aecb6409d3ba9fa21d3dd1ce43a30) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - # New Package: `@uapkg/diagnostics`

  **Location:** `packages/uapkg-diagnostics/`

  Provides structured, throw-free error handling across the `uapkg` monorepo.

  ***

  ## Core Types & Utilities
  - `Diagnostic`
    Base type with: `level`, `code`, `message`, `hint`, `data`

  - `DiagnosticBag`
    Collector with:

    - `add()`
    - `mergeArray()`
    - `hasErrors()`
    - `toFailure()`

  - `Result<T>`
    Union type:

    - `ResultOk<T>`
    - `ResultFail`

  - Factory helpers:
    - `ok()`
    - `fail()`
    - `fromDiagnostics()`

  ***

  ## Diagnostic Families

  ### General
  - `PARSE_ERROR`
  - `IO_ERROR`
  - `UNKNOWN_ERROR`

  ### Manifest
  - `MANIFEST_INVALID`
  - `LOCKFILE_INVALID`
  - `FORBIDDEN_OVERRIDES`
  - `UNRESOLVED_REGISTRY`
  - `MANIFEST_READ_ERROR`
  - `MANIFEST_WRITE_ERROR`

  ### Registry
  - `SCHEMA_INVALID`
  - `GIT_ERROR`
  - `NETWORK_ERROR`
  - `REGISTRY_NOT_FOUND`
  - `CACHE_READ_ERROR`
  - `LOCK_ACQUISITION_FAILED`

  ### Resolver
  - `VERSION_CONFLICT`
  - `VERSION_NOT_FOUND`
  - `PACKAGE_NOT_FOUND`
  - `CIRCULAR_DEP`
  - `REGISTRY_NAME_COLLISION`

  ### Pack
  - `CYCLIC_SYMLINK`
  - `SYMLINK_OUTSIDE_ROOT`
  - `INVALID_PATH`
  - `PLUGIN_ROOT_NOT_FOUND`
  - `UNRESOLVED_LFS`
  - `LFS_SKIPPED`
  - `NO_FILES_SELECTED`
  - `OUTFILE_IS_DIRECTORY`

  ***

  # Updates

  ## `@uapkg/config`
  - `ConfigFileRepository.read()` → `Result<ConfigReadResult>`
  - `ConfigFileRepository.write()` → `Result<void>`

  - `ConfigWriter`

    - `getRaw()`
    - `listRaw()`
    - `prepareSet()`
    - `prepareDelete()`
      → all return `Result<T>`

  - `ConfigLayerBuilder`
    Returns empty values on read failure

  - `ConfigInstance`
    Handles `Result` internally, exposes clean API

  - `pathSchema.validateConfigPath()` → `Result<void>`

  ***

  ## `@uapkg/pack`
  - `PackService.pack()` → `Promise<Result<PackResult>>`
  - `FileCrawler.collect()` → `Result<CollectedFile[]>`
  - `PluginRootResolver.resolve()` → `Result<ResolvedRoots>`
  - `PackManifestReader.read()` → `Result<PackManifest>`

  ***

  ## CLI
  - `ConfigCommand`

    - Handles `Result` from config operations
    - Returns exit code `1` on failure
    - Prints diagnostics

  - `PackCommand`
    - Handles `Result` from `pack()`
    - Logs diagnostics on failure

  ***

  # Tests
  - `diagnostics.test.ts`
    Covers `Result`, `DiagnosticBag`, and helpers

  - `config-instance.test.ts`
    Updated for nullable `getWithOrigin`

  - `pack-service.test.ts`
    Unwraps `Result` before accessing values

- [`7eb25bc`](https://github.com/MaximDevoir/ATO/commit/7eb25bcf841b17218aa2781befd48de737d82ea9) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - ## What Changed

  ### 1) `uapkg pack` improvements
  - Added pack-time exclusion of generated artifacts:
    - excludes `*.integrity`
    - excludes paired non-`.integrity` artifact
    - excludes current output archive path (and its `.integrity`) when inside plugin root
  - Added hard diagnostic failure when no `*.uplugin` descriptor exists.
  - Routed `uapkg pack` command failures through diagnostics reporter/formatter instead of raw log strings.

  ### 2) Diagnostics emit policy + dedupe
  - Extended base diagnostic model with emit metadata:
    - `emitPolicy: 'always' | 'once'`
    - `emitFingerprint`
  - Added reporter-side dedupe component and integrated it into `DiagnosticReporter`.
  - Dedupe state is process-wide (static) so "once" holds across reporter instances in one CLI lifetime.
  - Applied `emitPolicy: 'once'` to:
    - `REGISTRY_UNREACHABLE` (fingerprinted by registry name + URL)
    - `CONFIG_UNRESOLVED_DEFAULT_REGISTRY` (fingerprinted by registry name)

  ### 3) Registry singleton behavior
  - `RegistryCore` now uses a process-wide static registry pool so the same logical registry instance is reused across
    core instances.

  ### 4) Registry UX and command support
  - Improved `REGISTRY_NOT_FOUND` hint with actionable multiline setup guidance.
  - Added new CLI command: `uapkg registry`
    - `add`, `remove`, `list`, `use`
    - supports `--local` / `--global`
    - supports `--branch` / `--tag` / `--rev`
    - wraps `@uapkg/config` operations (no duplicate config logic)
  - `registry add` now writes `ref` atomically to avoid partial-object validation failures.

  ### 5) `config set` usability + tolerant config loading
  - `config set` now accepts scalar values (not JSON-only).
  - Added path-aware scalar parser for booleans/numbers/enums.
  - Added leaf-path enforcement for CLI `config set` (object-level writes rejected in CLI).
  - Added missing valid config paths and leaf-path helper.
  - Added full diagnostics-based tolerant config read/merge/resolve flow:
    - malformed JSON and type mismatches become diagnostics
    - unknown keys become diagnostics
    - no raw schema stack traces for recoverable issues
  - Split semantic validation out of base schema (`CONFIG_UNRESOLVED_DEFAULT_REGISTRY` etc).
  - Added deep-partial write schema support for `registries.*` so leaf updates like:
    - `registries.company.ref.type`
    - `registries.company.ref.value`
      work even when creating paths incrementally.

  ### 6) Diagnostics family/formatter additions for config
  - Added config diagnostic family and formatter/ink rendering support:
    - `CONFIG_INVALID_JSON`
    - `CONFIG_TYPE_MISMATCH`
    - `CONFIG_UNKNOWN_KEY`
    - `CONFIG_UNRESOLVED_DEFAULT_REGISTRY`
    - `CONFIG_INVALID_VALUE`
  - Wired into default formatter maps and ink component maps.

  ### 7) Runtime Ink stability fix
  - Fixed runtime `React is not defined` crashes in diagnostics ink views/components by adding runtime React imports in
    TSX files using JSX.

- [`3b9d01a`](https://github.com/MaximDevoir/ATO/commit/3b9d01afb678d003809e92f6457c5c704b4a4f0e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - release patch bump

- [`0bb07e6`](https://github.com/MaximDevoir/ATO/commit/0bb07e62abe70d716019a5089650f829c380a44b) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - feat: add @uapkg/config and @uapkg/log

- Updated dependencies [[`7d9cd65`](https://github.com/MaximDevoir/ATO/commit/7d9cd65d818aecb6409d3ba9fa21d3dd1ce43a30), [`7eb25bc`](https://github.com/MaximDevoir/ATO/commit/7eb25bcf841b17218aa2781befd48de737d82ea9), [`3b9d01a`](https://github.com/MaximDevoir/ATO/commit/3b9d01afb678d003809e92f6457c5c704b4a4f0e), [`0bb07e6`](https://github.com/MaximDevoir/ATO/commit/0bb07e62abe70d716019a5089650f829c380a44b)]:
  - @uapkg/package-manifest-schema@0.1.1
  - @uapkg/diagnostics-format@0.1.1
  - @uapkg/package-manifest@0.1.1
  - @uapkg/common-schema@0.1.1
  - @uapkg/registry-core@0.1.1
  - @uapkg/diagnostics@0.1.1
  - @uapkg/common@0.1.1
  - @uapkg/config@0.1.1
  - @uapkg/pack@0.1.1
  - @uapkg/log@0.1.1
  - @uapkg/installer@0.1.1

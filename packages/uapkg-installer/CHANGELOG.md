# @uapkg/installer

## 1.11.12

## 1.11.11

## 1.11.10

### Patch Changes

- Give recovery steps for edited vendored files on a fresh checkout. Patch suggestions account for local installation receipts and ambiguous package sources.

- Prevent partial installs when a plugin or shard fails to download or verify. uapkg prepares the full dependency graph before replacing installed packages or updating `uapkg.lock`.

- Recover managed plugins, local links, shard files and receipts together with the manifest and lockfile after an interrupted install. Run `uapkg install` to resume recovery. uapkg preserves conflicting edits and keeps the journal until rollback finishes.

- Fix intermittent Windows install failures when another project has a verified plugin archive open. uapkg reuses valid archives and coordinates repairs to damaged entries. Cache errors identify the package, path and cause.

- Retry temporary plugin and shard download failures with short randomized waits. uapkg honors `Retry-After` up to 30 seconds and stops for longer delays or permanent errors. Terminal and JSON diagnostics show the failed stage, attempt and known error code.

- Prevent `uapkg sync` from using an uncommitted lockfile. The new `uapkg sync --index` option refreshes IDE navigation for one run without changing your settings. Both commands stop before refreshing files if installation recovery is pending.

- Accept valid Windows file IDs that Node reports as negative when checking plugin ownership, shard transactions, IDE links and vendor inventories. Shard validation errors now distinguish invalid staged metadata from a damaged recovery journal.

- Identify the file and operation that failed during installation. Report distinct restoration and cleanup failures alongside the original error. JSON diagnostics include the transaction phase, affected paths and filesystem error code when available.

- Run installation hooks and update Unreal project settings after packages commit. Install reports distinguish prepared plugins from installed ones. If setup fails, the packages stay installed and uapkg explains how to retry.

## 1.11.9

## 1.11.8

### Patch Changes

- Give each game its own Unreal binaries, module manifests and generated headers for external local plugins and temporary links. Keep a shared checkout outside Unreal's plugin search paths. Source and content edits stay live. Run `uapkg sync` in each game to refresh copied SDK files or new top-level directories. Plugin authors can declare additional SDK files in `mount.inputs`.

- Detect duplicate Unreal plugins before applying a temporary link, including copies visible through junctions and additional plugin directories. If a mount refresh was interrupted, `PLUGIN_MOUNT_RECOVERY_CONFLICT` identifies an edited file or backup and explains how to preserve it before retrying.

- Recover generated shard bindings, runtime modules and build rules together with the manifest and lockfile after an interrupted install. Previews report pending recovery without changing project files. Recovery preserves conflicting edits even with `--force`.

- Recover interrupted vendor inventory updates, including when enabling or disabling vendoring and changing patches. If uapkg reports `VENDOR_FINALIZATION_PENDING`, resolve any reported conflict and run `uapkg install` before verifying the project offline.

- Fix temporary directory creation on Windows when long project or temporary paths previously interrupted installation, Git operations or lifecycle hooks.

## 1.11.7

## 1.11.6

## 1.11.5

## 1.11.4

## 1.11.3

## 1.11.2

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

## 1.10.1

### Patch Changes

- [`9ec329e`](https://github.com/uapkg/uapkg/commit/9ec329ea2e61fde84b55afec0e0fba7e92623810) - uapkg now installs registry and Git dependencies in `Plugins/uapkg/<package>` by default.
  Direct and transitive dependencies share this directory, so you can add `/Plugins/uapkg/`
  to your project's `.gitignore`.

  Explicit project paths still take precedence. Existing installations are not moved automatically.
  To keep a plugin in `Plugins/mesh`, set `"path": "Plugins/mesh"` on its dependency in the project's `uapkg.json`.

## 1.10.0

## 1.9.8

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

- Updated dependencies []:
  - @uapkg/common@1.9.5
  - @uapkg/common-schema@1.9.5
  - @uapkg/config@1.9.5
  - @uapkg/diagnostics@1.9.5
  - @uapkg/package-claims@1.9.5
  - @uapkg/package-manifest@1.9.5
  - @uapkg/package-manifest-schema@1.9.5
  - @uapkg/registry-core@1.9.5
  - @uapkg/registry-schema@1.9.5

## 1.9.4

### Patch Changes

- [`2b7a46a`](https://github.com/uapkg/uapkg/commit/2b7a46a94d5b59489bb50dada7868f8ef085ee5e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Review unsaved text edits with `uapkg patch status <package> --diff`. Patch include and exclude filters accept plugin-relative files, directories, and glob patterns with either path separator.

  Link commands and their previews report when Git tracks files under the plugin install path and explain when to unlink before staging changes.

- [`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Preview the effects of forcing a blocked plugin switch or patch operation on the first dry run. Link a plugin by its folder when its manifest supplies the package name. Use file, folder, or glob filters with `patch remove` to remove individual entries from a saved patch.

- Updated dependencies [[`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da)]:
  - @uapkg/package-manifest@1.9.4
  - @uapkg/diagnostics@1.9.4
  - @uapkg/common@1.9.4
  - @uapkg/common-schema@1.9.4
  - @uapkg/config@1.9.4
  - @uapkg/package-claims@1.9.4
  - @uapkg/package-manifest-schema@1.9.4
  - @uapkg/registry-core@1.9.4
  - @uapkg/registry-schema@1.9.4

## 1.9.3

### Patch Changes

- [`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Link project dependencies to plugin folders on your computer and save reproducible patches for registry and Git plugins. Link and unlink reconcile the project manifest and lockfile. Unlink reinstalls the dependency with the project's current patch. Retry a switch with `--force` to discard unsaved edits in the installed plugin or replace a recognized copy. uapkg preserves other plugins at the install path and automatically excludes generated project state from Git.

  `uapkg list` and `uapkg patch status` show where a project link points. Forced switches identify the plugin they preserve. Patch updates report saved and skipped edits and add a Git attributes rule when needed to preserve the patch's exact bytes.

  Repair a recorded link with `uapkg link <package>`, review a saved diff with `uapkg patch show <package>`, and remove it with `uapkg patch remove <package>`. Link and patch reports group new build output separately from plugin edits. Frozen installs list all local overrides that need to be unlinked.

  Preview a link or unlink with `--dry-run`, including which files a forced switch would discard or keep. New patches choose an available filename automatically. Patch previews show the size of selected binary changes, the complete patch size, and any Git attributes edit needed to save it.

- Updated dependencies [[`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a)]:
  - @uapkg/common@1.9.3
  - @uapkg/package-manifest@1.9.3
  - @uapkg/package-manifest-schema@1.9.3
  - @uapkg/package-claims@1.9.3
  - @uapkg/common-schema@1.9.3
  - @uapkg/config@1.9.3
  - @uapkg/diagnostics@1.9.3
  - @uapkg/registry-core@1.9.3
  - @uapkg/registry-schema@1.9.3

## 1.9.2

### Patch Changes

- Updated dependencies [[`bb47d1e`](https://github.com/uapkg/uapkg/commit/bb47d1eca3af496f7be8826b7576931ebacf605d)]:
  - @uapkg/package-manifest-schema@1.9.2
  - @uapkg/package-claims@1.9.2
  - @uapkg/common@1.9.2
  - @uapkg/common-schema@1.9.2
  - @uapkg/config@1.9.2
  - @uapkg/diagnostics@1.9.2
  - @uapkg/package-manifest@1.9.2
  - @uapkg/registry-core@1.9.2
  - @uapkg/registry-schema@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/package-manifest-schema@1.9.1
  - @uapkg/package-manifest@1.9.1
  - @uapkg/common@1.9.1
  - @uapkg/common-schema@1.9.1
  - @uapkg/config@1.9.1
  - @uapkg/diagnostics@1.9.1
  - @uapkg/package-claims@1.9.1
  - @uapkg/registry-core@1.9.1
  - @uapkg/registry-schema@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.0
  - @uapkg/common-schema@1.9.0
  - @uapkg/config@1.9.0
  - @uapkg/diagnostics@1.9.0
  - @uapkg/package-claims@1.9.0
  - @uapkg/package-manifest@1.9.0
  - @uapkg/package-manifest-schema@1.9.0
  - @uapkg/registry-core@1.9.0
  - @uapkg/registry-schema@1.9.0

## 1.8.3

### Patch Changes

- [`f627896`](https://github.com/uapkg/uapkg/commit/f6278969dcfb0b1d46835e074cbcc5e414e79f6f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Discover the Unreal Engine associated with a project and report its version and branch, or a discovery outcome, once per CLI telemetry session.

- Updated dependencies []:
  - @uapkg/common@1.8.3
  - @uapkg/common-schema@1.8.3
  - @uapkg/config@1.8.3
  - @uapkg/diagnostics@1.8.3
  - @uapkg/package-claims@1.8.3
  - @uapkg/package-manifest@1.8.3
  - @uapkg/package-manifest-schema@1.8.3
  - @uapkg/registry-core@1.8.3
  - @uapkg/registry-schema@1.8.3

## 1.8.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.2
  - @uapkg/common-schema@1.8.2
  - @uapkg/config@1.8.2
  - @uapkg/diagnostics@1.8.2
  - @uapkg/package-claims@1.8.2
  - @uapkg/package-manifest@1.8.2
  - @uapkg/package-manifest-schema@1.8.2
  - @uapkg/registry-core@1.8.2
  - @uapkg/registry-schema@1.8.2

## 1.8.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.1
  - @uapkg/common-schema@1.8.1
  - @uapkg/config@1.8.1
  - @uapkg/diagnostics@1.8.1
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
  - @uapkg/config@1.8.0
  - @uapkg/common@1.8.0
  - @uapkg/common-schema@1.8.0
  - @uapkg/diagnostics@1.8.0
  - @uapkg/package-claims@1.8.0
  - @uapkg/package-manifest@1.8.0
  - @uapkg/package-manifest-schema@1.8.0
  - @uapkg/registry-core@1.8.0
  - @uapkg/registry-schema@1.8.0

## 1.7.6

### Patch Changes

- [`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Show the configured registry name when a package lookup fails or registry metadata is invalid. When an update targets a package missing from `uapkg.json`, identify the missing project dependency.

- Updated dependencies [[`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79)]:
  - @uapkg/diagnostics@1.7.6
  - @uapkg/registry-core@1.7.6
  - @uapkg/common@1.7.6
  - @uapkg/common-schema@1.7.6
  - @uapkg/config@1.7.6
  - @uapkg/package-claims@1.7.6
  - @uapkg/package-manifest@1.7.6
  - @uapkg/package-manifest-schema@1.7.6
  - @uapkg/registry-schema@1.7.6

## 1.7.5

### Patch Changes

- Updated dependencies [[`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4)]:
  - @uapkg/config@1.7.5
  - @uapkg/diagnostics@1.7.5
  - @uapkg/package-manifest@1.7.5
  - @uapkg/common@1.7.5
  - @uapkg/common-schema@1.7.5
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
  - @uapkg/package-manifest@1.7.4
  - @uapkg/registry-core@1.7.4
  - @uapkg/registry-schema@1.7.4
  - @uapkg/common-schema@1.7.4
  - @uapkg/package-claims@1.7.4
  - @uapkg/package-manifest-schema@1.7.4

## 1.7.3

### Patch Changes

- Updated dependencies [[`eecaa09`](https://github.com/uapkg/uapkg/commit/eecaa09596826befc9be26196306bda7eca49663)]:
  - @uapkg/config@1.7.3
  - @uapkg/common-schema@1.7.3
  - @uapkg/common@1.7.3
  - @uapkg/diagnostics@1.7.3
  - @uapkg/package-claims@1.7.3
  - @uapkg/package-manifest@1.7.3
  - @uapkg/package-manifest-schema@1.7.3
  - @uapkg/registry-core@1.7.3
  - @uapkg/registry-schema@1.7.3

## 1.7.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.2
  - @uapkg/common-schema@1.7.2
  - @uapkg/config@1.7.2
  - @uapkg/diagnostics@1.7.2
  - @uapkg/package-claims@1.7.2
  - @uapkg/package-manifest@1.7.2
  - @uapkg/package-manifest-schema@1.7.2
  - @uapkg/registry-core@1.7.2
  - @uapkg/registry-schema@1.7.2

## 1.7.1

### Patch Changes

- Updated dependencies [[`88a9296`](https://github.com/uapkg/uapkg/commit/88a92963fcb4f2055ffa6c6b85c5817c95fdcd74)]:
  - @uapkg/config@1.7.1
  - @uapkg/common@1.7.1
  - @uapkg/common-schema@1.7.1
  - @uapkg/diagnostics@1.7.1
  - @uapkg/package-claims@1.7.1
  - @uapkg/package-manifest@1.7.1
  - @uapkg/package-manifest-schema@1.7.1
  - @uapkg/registry-core@1.7.1
  - @uapkg/registry-schema@1.7.1

## 1.7.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.0
  - @uapkg/common-schema@1.7.0
  - @uapkg/config@1.7.0
  - @uapkg/diagnostics@1.7.0
  - @uapkg/package-claims@1.7.0
  - @uapkg/package-manifest@1.7.0
  - @uapkg/package-manifest-schema@1.7.0
  - @uapkg/registry-core@1.7.0
  - @uapkg/registry-schema@1.7.0

## 1.6.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.6.0
  - @uapkg/common-schema@1.6.0
  - @uapkg/config@1.6.0
  - @uapkg/diagnostics@1.6.0
  - @uapkg/package-claims@1.6.0
  - @uapkg/package-manifest@1.6.0
  - @uapkg/package-manifest-schema@1.6.0
  - @uapkg/registry-core@1.6.0
  - @uapkg/registry-schema@1.6.0

## 1.5.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.5.1
  - @uapkg/common-schema@1.5.1
  - @uapkg/config@1.5.1
  - @uapkg/diagnostics@1.5.1
  - @uapkg/package-claims@1.5.1
  - @uapkg/package-manifest@1.5.1
  - @uapkg/package-manifest-schema@1.5.1
  - @uapkg/registry-core@1.5.1
  - @uapkg/registry-schema@1.5.1

## 1.5.0

### Patch Changes

- Updated dependencies [[`9315a6f`](https://github.com/uapkg/uapkg/commit/9315a6fd6f7d56723563dc45c22f278a464aa8f5)]:
  - @uapkg/config@1.5.0
  - @uapkg/package-manifest-schema@1.5.0
  - @uapkg/common@1.5.0
  - @uapkg/common-schema@1.5.0
  - @uapkg/diagnostics@1.5.0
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
  - @uapkg/package-claims@1.3.2
  - @uapkg/package-manifest@1.3.2
  - @uapkg/package-manifest-schema@1.3.2
  - @uapkg/registry-core@1.3.2
  - @uapkg/registry-schema@1.3.2

## 1.3.1

### Patch Changes

- [`aa1e603`](https://github.com/MaximDevoir/uapkg/commit/aa1e6032928cfeab7afcbce54cabf9858c10677d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Download registry artifacts through bounded, scheme-safe redirects and retain byte-stream compatibility with legacy GitHub release-asset API URLs.

- [`2a3f4de`](https://github.com/MaximDevoir/uapkg/commit/2a3f4de35497b34d02414413bc64dafb587044a2) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Publish normalized package-claims schemas and the versioned registry metadata contract, with a shared context-aware package-registry manifest validator for public and private registries.

  Share compatible Zod instances through peer dependencies, permit private registry records and lock entries without Git trees, and fail closed on missing or unsupported registry metadata and public records missing required Git provenance.

  Represent common-schema brands with JSON Schema-compatible type-only branding, expose package-name constraints on claims record keys, and reject non-canonical prefixed package versions.

- [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Internal migration to Vite+

- Updated dependencies [[`1b0e624`](https://github.com/MaximDevoir/uapkg/commit/1b0e624c8f78a1c496cef389838948e94f742c7f), [`2a3f4de`](https://github.com/MaximDevoir/uapkg/commit/2a3f4de35497b34d02414413bc64dafb587044a2), [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5)]:
  - @uapkg/diagnostics@1.3.1
  - @uapkg/common-schema@1.3.1
  - @uapkg/config@1.3.1
  - @uapkg/package-claims@1.3.1
  - @uapkg/package-manifest-schema@1.3.1
  - @uapkg/registry-schema@1.3.1
  - @uapkg/registry-core@1.3.1
  - @uapkg/package-manifest@1.3.1
  - @uapkg/common@1.3.1

## 1.3.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.3.0
  - @uapkg/common-schema@1.3.0
  - @uapkg/config@1.3.0
  - @uapkg/diagnostics@1.3.0
  - @uapkg/package-claims@1.3.0
  - @uapkg/package-manifest@1.3.0
  - @uapkg/package-manifest-schema@1.3.0
  - @uapkg/registry-core@1.3.0
  - @uapkg/registry-schema@1.3.0

## 1.2.0

### Minor Changes

- [`3f4fadb`](https://github.com/MaximDevoir/uapkg/commit/3f4fadbb963d78df7715a5b48350e25dff81575c) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Move publishing and installation to the artifact-first v1 model.

  `uapkg publish` now observes the exact release artifact (fresh download or `--asset-path`), reads the packaged `uapkg.json` claims from it, and submits the observed integrity and normalized claims to the dedicated `POST /v1/registry-requests/publish` route with a persisted idempotency key, polling the new `queued → checking → accepted → ready` status vocabulary (`--manifest-path` and client-side kind selection are removed). New `uapkg yank`, `unyank`, `unpublish`, `deprecate`, and `undeprecate` commands submit the route-derived lifecycle operations.

  The new `@uapkg/package-claims` package provides the shared packaged-manifest reader, canonical-JSON claims normalization, and comparison used by both publish preflight and the installer. Installation is now verification-gated: every package must pass exact size, SHA-256, and packaged-claims comparison before activation, dependency edges are only trusted from verified parents, and installs report installed/failed/skipped outcomes instead of failing open.

  Schemas adopt the v1 contracts: scoped package names (`@scope/name`) with a shared registry path layout, exact `sha256:`-prefixed asset hashes, a normalized `private` flag on registry version records with tolerant parsing of unknown members, inherited registries expressed by omission, and a fail-closed lockfile version.

### Patch Changes

- Updated dependencies [[`3f4fadb`](https://github.com/MaximDevoir/uapkg/commit/3f4fadbb963d78df7715a5b48350e25dff81575c), [`ed4ab0a`](https://github.com/MaximDevoir/uapkg/commit/ed4ab0a2ade631e882dfa551db1daa7b6031d7b6), [`2d9b24a`](https://github.com/MaximDevoir/uapkg/commit/2d9b24aa5b64f8e9fce4621f26dfbed8f700a98c), [`848a0c5`](https://github.com/MaximDevoir/uapkg/commit/848a0c5d9e25aeb69b829a2fd0ca1f78016273bb), [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f), [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f), [`42cce65`](https://github.com/MaximDevoir/uapkg/commit/42cce65960a0e45ef800af0a4f8711b8ee92b065)]:
  - @uapkg/common-schema@1.2.0
  - @uapkg/package-claims@1.2.0
  - @uapkg/package-manifest@1.2.0
  - @uapkg/package-manifest-schema@1.2.0
  - @uapkg/registry-core@1.2.0
  - @uapkg/registry-schema@1.2.0
  - @uapkg/diagnostics@1.2.0
  - @uapkg/config@1.2.0
  - @uapkg/common@1.2.0

## 1.1.10

### Patch Changes

- [`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: sync dependencies

- Updated dependencies [[`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923)]:
  - @uapkg/common@1.1.10
  - @uapkg/common-schema@1.1.10
  - @uapkg/config@1.1.10
  - @uapkg/diagnostics@1.1.10
  - @uapkg/package-manifest@1.1.10
  - @uapkg/package-manifest-schema@1.1.10
  - @uapkg/registry-core@1.1.10

## 1.1.9

### Patch Changes

- [`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: build before publish

- Updated dependencies [[`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e)]:
  - @uapkg/package-manifest-schema@1.1.9
  - @uapkg/package-manifest@1.1.9
  - @uapkg/common-schema@1.1.9
  - @uapkg/registry-core@1.1.9
  - @uapkg/diagnostics@1.1.9
  - @uapkg/common@1.1.9
  - @uapkg/config@1.1.9

## 1.1.8

### Patch Changes

- [`e2c21da`](https://github.com/MaximDevoir/uapkg/commit/e2c21dad6c2164cbf73f35038cb66b4ecbe3a949) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: remove unused README files from uapkg packages

- Updated dependencies [[`e2c21da`](https://github.com/MaximDevoir/uapkg/commit/e2c21dad6c2164cbf73f35038cb66b4ecbe3a949)]:
  - @uapkg/config@1.1.8
  - @uapkg/common@1.1.8
  - @uapkg/common-schema@1.1.8
  - @uapkg/diagnostics@1.1.8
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
  - @uapkg/package-manifest@1.1.7
  - @uapkg/package-manifest-schema@1.1.7
  - @uapkg/registry-core@1.1.7

## 1.1.6

### Patch Changes

- [`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Finish up moving to dedicated Git repo

- [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - bump version

- Updated dependencies [[`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a), [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56)]:
  - @uapkg/package-manifest-schema@1.1.6
  - @uapkg/package-manifest@1.1.6
  - @uapkg/common-schema@1.1.6
  - @uapkg/registry-core@1.1.6
  - @uapkg/diagnostics@1.1.6
  - @uapkg/common@1.1.6
  - @uapkg/config@1.1.6

## 0.1.2

### Patch Changes

- [`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: refactor to replace `uapkg` package with `@uapkg/cli` across dependencies and services

- Updated dependencies [[`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d)]:
  - @uapkg/common@0.1.2
  - @uapkg/common-schema@0.1.2
  - @uapkg/config@0.1.2
  - @uapkg/diagnostics@0.1.2
  - @uapkg/package-manifest@0.1.2
  - @uapkg/package-manifest-schema@0.1.2
  - @uapkg/registry-core@0.1.2

## 0.1.1

### Patch Changes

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

- Updated dependencies [[`7d9cd65`](https://github.com/MaximDevoir/ATO/commit/7d9cd65d818aecb6409d3ba9fa21d3dd1ce43a30), [`7eb25bc`](https://github.com/MaximDevoir/ATO/commit/7eb25bcf841b17218aa2781befd48de737d82ea9), [`3b9d01a`](https://github.com/MaximDevoir/ATO/commit/3b9d01afb678d003809e92f6457c5c704b4a4f0e), [`0bb07e6`](https://github.com/MaximDevoir/ATO/commit/0bb07e62abe70d716019a5089650f829c380a44b)]:
  - @uapkg/package-manifest-schema@0.1.1
  - @uapkg/package-manifest@0.1.1
  - @uapkg/common-schema@0.1.1
  - @uapkg/registry-core@0.1.1
  - @uapkg/diagnostics@0.1.1
  - @uapkg/common@0.1.1
  - @uapkg/config@0.1.1

# @uapkg/diagnostics

## 1.11.12

### Patch Changes

- Show whether a registry lock wait ended because the owner stopped changing or the total limit expired. Terminal and JSON reports include the wait limits and observed handoffs. In JSON, `timeoutMs` includes any extensions.

- Report Git exit codes separately from HTTP errors. `REGISTRY_UNREACHABLE` now exposes `gitExitCode` and includes `httpStatus` only when Git reports an HTTP error. Git exit 128 no longer appears as HTTP 128. Both codes are optional, as is `GIT_ERROR.data.exitCode` when Git returns no exit code.

## 1.11.11

### Patch Changes

- Show the registry name, lock path and elapsed wait in terminal and JSON timeout reports. Include the last observed owner PID and heartbeat age when available. JSON reports also include the configured timeout.

- For library callers, `createLockAcquisitionFailedDiagnostic` now takes one object with `lockPath`, `waitedMs` and `timeoutMs`. The `registryName`, `ownerPid` and `heartbeatAgeMs` fields are optional.

## 1.11.10

### Patch Changes

- Explain which packages require incompatible versions when a new dependency rules out a previously locked version. The conflict report includes peer requirements.

- Recover managed plugins, local links, shard files and receipts together with the manifest and lockfile after an interrupted install. Run `uapkg install` to resume recovery. uapkg preserves conflicting edits and keeps the journal until rollback finishes.

- Fix intermittent Windows install failures when another project has a verified plugin archive open. uapkg reuses valid archives and coordinates repairs to damaged entries. Cache errors identify the package, path and cause.

- Retry temporary plugin and shard download failures with short randomized waits. uapkg honors `Retry-After` up to 30 seconds and stops for longer delays or permanent errors. Terminal and JSON diagnostics show the failed stage, attempt and known error code.

- Identify the file and operation that failed during installation. Report distinct restoration and cleanup failures alongside the original error. JSON diagnostics include the transaction phase, affected paths and filesystem error code when available.

## 1.11.9

## 1.11.8

### Patch Changes

- Detect duplicate Unreal plugins before applying a temporary link, including copies visible through junctions and additional plugin directories. If a mount refresh was interrupted, `PLUGIN_MOUNT_RECOVERY_CONFLICT` identifies an edited file or backup and explains how to preserve it before retrying.

- Explain stale plugin and registry shard pins in `uapkg install --frozen` with the locked and requested sources or versions. Git peer conflicts now identify the selected revision, the plugin that requires the peer and its version range.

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

## 1.10.2

## 1.10.1

## 1.10.0

## 1.9.8

## 1.9.7

## 1.9.6

### Patch Changes

- [`07d52c5`](https://github.com/uapkg/uapkg/commit/07d52c5207f22a862fc6cae84e5857fe947d2860) - Write lockfile-sync reports to the active user profile, print the report path on failure, and retain the 100 most recent reports across projects. Store workspace locks and integration recovery records under the Git-ignored `.uapkg/state/` directory.

  Keep integration ownership in the shareable `.uapkg/integration-ownership.json` file and lifecycle work directories under `.uapkg/state/`. Extract packages in the system temporary directory and recover interrupted workspace updates using staged files and backups under `.uapkg/state/transactions/`.

## 1.9.5

## 1.9.4

### Patch Changes

- [`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Preview the effects of forcing a blocked plugin switch or patch operation on the first dry run. Link a plugin by its folder when its manifest supplies the package name. Use file, folder, or glob filters with `patch remove` to remove individual entries from a saved patch.

## 1.9.3

## 1.9.2

## 1.9.1

## 1.9.0

## 1.8.3

## 1.8.2

## 1.8.1

## 1.8.0

## 1.7.6

### Patch Changes

- [`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Show the configured registry name when a package lookup fails or registry metadata is invalid. When an update targets a package missing from `uapkg.json`, identify the missing project dependency.

## 1.7.5

### Patch Changes

- [`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Apply the configured minimum release age when adding a new plugin and its dependencies. A bare `uapkg add` saves the highest eligible stable version that works with the project and reports any newer compatible release held back by age.

  Set `packages.resolution.applyReleaseAgeToNewPackages` to `false` to opt out for newly added plugins and their exclusively new dependencies. Use `--ignore-release-age` to bypass the cooldown for a single command.

## 1.7.4

### Patch Changes

- [`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Apply a configurable minimum release age to implicit plugin resolution and updates. The default is three days. Preserve compatible lockfile entries, support recursive targeted updates, and report releases held back by the cooldown. Registry package versions now require a publication timestamp in Unix seconds.

  Finish CLI progress reporting when an installation completes or fails, and stage extracted plugins on the project volume so installs work across Windows drives.

## 1.7.3

## 1.7.2

## 1.7.1

## 1.7.0

## 1.6.0

## 1.5.1

## 1.5.0

## 1.4.0

## 1.3.2

## 1.3.1

### Patch Changes

- [`1b0e624`](https://github.com/MaximDevoir/uapkg/commit/1b0e624c8f78a1c496cef389838948e94f742c7f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Render synchronous publish submission failures as typed, actionable diagnostics with validated context and recovery resources.

- [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Internal migration to Vite+

## 1.3.0

## 1.2.0

### Patch Changes

- [`ed4ab0a`](https://github.com/MaximDevoir/uapkg/commit/ed4ab0a2ade631e882dfa551db1daa7b6031d7b6) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Make CLI reauthorization atomically replace the saved registry login and report concurrent replacement conflicts.

- [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Canonicalize Git registry identities across equivalent coordinates and report malformed or colliding local registry caches before Git updates.

- [`42cce65`](https://github.com/MaximDevoir/uapkg/commit/42cce65960a0e45ef800af0a4f8711b8ee92b065) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add stable field-specific `whoami` output, canonical account metadata, and shared JSON success and error reporting helpers.

## 1.1.10

### Patch Changes

- [`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: sync dependencies

## 1.1.9

### Patch Changes

- [`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: build before publish

## 1.1.8

## 1.1.7

### Patch Changes

- [`c89d066`](https://github.com/MaximDevoir/uapkg/commit/c89d066831e1add8785fe77912222f892927d389) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - ci: OIDC CI Publish Test

## 1.1.6

### Patch Changes

- [`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Finish up moving to dedicated Git repo

- [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - bump version

## 0.1.2

### Patch Changes

- [`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: refactor to replace `uapkg` package with `@uapkg/cli` across dependencies and services

## 0.1.1

### Patch Changes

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

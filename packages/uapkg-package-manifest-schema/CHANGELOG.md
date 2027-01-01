# @uapkg/package-manifest-schema

## 1.11.12

## 1.11.11

## 1.11.10

## 1.11.9

## 1.11.8

### Patch Changes

- Give each game its own Unreal binaries, module manifests and generated headers for external local plugins and temporary links. Keep a shared checkout outside Unreal's plugin search paths. Source and content edits stay live. Run `uapkg sync` in each game to refresh copied SDK files or new top-level directories. Plugin authors can declare additional SDK files in `mount.inputs`.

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

## 1.9.7

## 1.9.6

## 1.9.5

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.9.5
  - @uapkg/diagnostics@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies [[`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da)]:
  - @uapkg/diagnostics@1.9.4
  - @uapkg/common-schema@1.9.4

## 1.9.3

### Patch Changes

- [`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Link project dependencies to plugin folders on your computer and save reproducible patches for registry and Git plugins. Link and unlink reconcile the project manifest and lockfile. Unlink reinstalls the dependency with the project's current patch. Retry a switch with `--force` to discard unsaved edits in the installed plugin or replace a recognized copy. uapkg preserves other plugins at the install path and automatically excludes generated project state from Git.

  `uapkg list` and `uapkg patch status` show where a project link points. Forced switches identify the plugin they preserve. Patch updates report saved and skipped edits and add a Git attributes rule when needed to preserve the patch's exact bytes.

  Repair a recorded link with `uapkg link <package>`, review a saved diff with `uapkg patch show <package>`, and remove it with `uapkg patch remove <package>`. Link and patch reports group new build output separately from plugin edits. Frozen installs list all local overrides that need to be unlinked.

  Preview a link or unlink with `--dry-run`, including which files a forced switch would discard or keep. New patches choose an available filename automatically. Patch previews show the size of selected binary changes, the complete patch size, and any Git attributes edit needed to save it.

- Updated dependencies []:
  - @uapkg/common-schema@1.9.3
  - @uapkg/diagnostics@1.9.3

## 1.9.2

### Patch Changes

- [`bb47d1e`](https://github.com/uapkg/uapkg/commit/bb47d1eca3af496f7be8826b7576931ebacf605d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Reject project dependency overrides when packing, publishing, or installing plugin artifacts.

- Updated dependencies []:
  - @uapkg/common-schema@1.9.2
  - @uapkg/diagnostics@1.9.2

## 1.9.1

### Patch Changes

- Use lockfile version 1 for both registry and Git dependencies while retaining Git source details.

- Updated dependencies []:
  - @uapkg/common-schema@1.9.1
  - @uapkg/diagnostics@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.9.0
  - @uapkg/diagnostics@1.9.0

## 1.8.3

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.8.3
  - @uapkg/diagnostics@1.8.3

## 1.8.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.8.2
  - @uapkg/diagnostics@1.8.2

## 1.8.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.8.1
  - @uapkg/diagnostics@1.8.1

## 1.8.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.8.0
  - @uapkg/diagnostics@1.8.0

## 1.7.6

### Patch Changes

- Updated dependencies [[`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79)]:
  - @uapkg/diagnostics@1.7.6
  - @uapkg/common-schema@1.7.6

## 1.7.5

### Patch Changes

- Updated dependencies [[`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4)]:
  - @uapkg/diagnostics@1.7.5
  - @uapkg/common-schema@1.7.5

## 1.7.4

### Patch Changes

- Updated dependencies [[`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f)]:
  - @uapkg/diagnostics@1.7.4
  - @uapkg/common-schema@1.7.4

## 1.7.3

### Patch Changes

- Updated dependencies [[`eecaa09`](https://github.com/uapkg/uapkg/commit/eecaa09596826befc9be26196306bda7eca49663)]:
  - @uapkg/common-schema@1.7.3
  - @uapkg/diagnostics@1.7.3

## 1.7.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.7.2
  - @uapkg/diagnostics@1.7.2

## 1.7.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.7.1
  - @uapkg/diagnostics@1.7.1

## 1.7.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.7.0
  - @uapkg/diagnostics@1.7.0

## 1.6.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.6.0
  - @uapkg/diagnostics@1.6.0

## 1.5.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.5.1
  - @uapkg/diagnostics@1.5.1

## 1.5.0

### Minor Changes

- [`9315a6f`](https://github.com/uapkg/uapkg/commit/9315a6fd6f7d56723563dc45c22f278a464aa8f5) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Move the `uapkg` command to a native Rust launcher with exact game-project CLI
  pins, isolated version caches, GitHub and npm engine sources, and explicit
  installation-aware launcher updates. The npm CLI package no longer registers a
  command. New game project manifests record their CLI version automatically.

  Add `uapkg --debug-info` for copyable system and version-selection diagnostics.

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.5.0
  - @uapkg/diagnostics@1.5.0

## 1.4.0

### Patch Changes

- @uapkg/common-schema@1.4.0
- @uapkg/diagnostics@1.4.0

## 1.3.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.3.2
  - @uapkg/diagnostics@1.3.2

## 1.3.1

### Patch Changes

- [`2a3f4de`](https://github.com/MaximDevoir/uapkg/commit/2a3f4de35497b34d02414413bc64dafb587044a2) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Publish normalized package-claims schemas and the versioned registry metadata contract, with a shared context-aware package-registry manifest validator for public and private registries.

  Share compatible Zod instances through peer dependencies, permit private registry records and lock entries without Git trees, and fail closed on missing or unsupported registry metadata and public records missing required Git provenance.

  Represent common-schema brands with JSON Schema-compatible type-only branding, expose package-name constraints on claims record keys, and reject non-canonical prefixed package versions.

- [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Internal migration to Vite+

- Updated dependencies [[`1b0e624`](https://github.com/MaximDevoir/uapkg/commit/1b0e624c8f78a1c496cef389838948e94f742c7f), [`2a3f4de`](https://github.com/MaximDevoir/uapkg/commit/2a3f4de35497b34d02414413bc64dafb587044a2), [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5)]:
  - @uapkg/diagnostics@1.3.1
  - @uapkg/common-schema@1.3.1

## 1.3.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.3.0
  - @uapkg/diagnostics@1.3.0

## 1.2.0

### Minor Changes

- [`3f4fadb`](https://github.com/MaximDevoir/uapkg/commit/3f4fadbb963d78df7715a5b48350e25dff81575c) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Move publishing and installation to the artifact-first v1 model.

  `uapkg publish` now observes the exact release artifact (fresh download or `--asset-path`), reads the packaged `uapkg.json` claims from it, and submits the observed integrity and normalized claims to the dedicated `POST /v1/registry-requests/publish` route with a persisted idempotency key, polling the new `queued → checking → accepted → ready` status vocabulary (`--manifest-path` and client-side kind selection are removed). New `uapkg yank`, `unyank`, `unpublish`, `deprecate`, and `undeprecate` commands submit the route-derived lifecycle operations.

  The new `@uapkg/package-claims` package provides the shared packaged-manifest reader, canonical-JSON claims normalization, and comparison used by both publish preflight and the installer. Installation is now verification-gated: every package must pass exact size, SHA-256, and packaged-claims comparison before activation, dependency edges are only trusted from verified parents, and installs report installed/failed/skipped outcomes instead of failing open.

  Schemas adopt the v1 contracts: scoped package names (`@scope/name`) with a shared registry path layout, exact `sha256:`-prefixed asset hashes, a normalized `private` flag on registry version records with tolerant parsing of unknown members, inherited registries expressed by omission, and a fail-closed lockfile version.

- [`2d9b24a`](https://github.com/MaximDevoir/uapkg/commit/2d9b24aa5b64f8e9fce4621f26dfbed8f700a98c) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add browser-based, DPoP-bound registry login and the control-plane publishing command set.

  Extend publish manifest coordinates and ensure forced registry refreshes bypass both freshness checks.

### Patch Changes

- Updated dependencies [[`3f4fadb`](https://github.com/MaximDevoir/uapkg/commit/3f4fadbb963d78df7715a5b48350e25dff81575c), [`ed4ab0a`](https://github.com/MaximDevoir/uapkg/commit/ed4ab0a2ade631e882dfa551db1daa7b6031d7b6), [`848a0c5`](https://github.com/MaximDevoir/uapkg/commit/848a0c5d9e25aeb69b829a2fd0ca1f78016273bb), [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f), [`42cce65`](https://github.com/MaximDevoir/uapkg/commit/42cce65960a0e45ef800af0a4f8711b8ee92b065)]:
  - @uapkg/common-schema@1.2.0
  - @uapkg/diagnostics@1.2.0

## 1.1.10

### Patch Changes

- [`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: sync dependencies

- Updated dependencies [[`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923)]:
  - @uapkg/common-schema@1.1.10
  - @uapkg/diagnostics@1.1.10

## 1.1.9

### Patch Changes

- [`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: build before publish

- Updated dependencies [[`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e)]:
  - @uapkg/common-schema@1.1.9
  - @uapkg/diagnostics@1.1.9

## 1.1.8

### Patch Changes

- Updated dependencies []:
  - @uapkg/common-schema@1.1.8
  - @uapkg/diagnostics@1.1.8

## 1.1.7

### Patch Changes

- [`c89d066`](https://github.com/MaximDevoir/uapkg/commit/c89d066831e1add8785fe77912222f892927d389) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - ci: OIDC CI Publish Test

- Updated dependencies [[`c89d066`](https://github.com/MaximDevoir/uapkg/commit/c89d066831e1add8785fe77912222f892927d389)]:
  - @uapkg/common-schema@1.1.7
  - @uapkg/diagnostics@1.1.7

## 1.1.6

### Patch Changes

- [`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Finish up moving to dedicated Git repo

- [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - bump version

- Updated dependencies [[`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a), [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56)]:
  - @uapkg/common-schema@1.1.6
  - @uapkg/diagnostics@1.1.6

## 0.1.2

### Patch Changes

- [`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: refactor to replace `uapkg` package with `@uapkg/cli` across dependencies and services

- Updated dependencies [[`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d)]:
  - @uapkg/common-schema@0.1.2
  - @uapkg/diagnostics@0.1.2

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

- Updated dependencies [[`7d9cd65`](https://github.com/MaximDevoir/ATO/commit/7d9cd65d818aecb6409d3ba9fa21d3dd1ce43a30), [`7eb25bc`](https://github.com/MaximDevoir/ATO/commit/7eb25bcf841b17218aa2781befd48de737d82ea9), [`3b9d01a`](https://github.com/MaximDevoir/ATO/commit/3b9d01afb678d003809e92f6457c5c704b4a4f0e)]:
  - @uapkg/common-schema@0.1.1
  - @uapkg/diagnostics@0.1.1

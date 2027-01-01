# @uapkg/config

## 1.11.12

## 1.11.11

## 1.11.10

## 1.11.9

## 1.11.8

## 1.11.7

## 1.11.6

## 1.11.5

## 1.11.4

## 1.11.3

## 1.11.2

## 1.11.1

## 1.11.0

### Minor Changes

- [`9c490ef`](https://github.com/uapkg/uapkg/commit/9c490ef81e76c4e8782733ab5f1b6f2e9d3a470f) - Improve Rider navigation and completion for Unreal shards with short, per-module paths to the original source. Installs preserve unchanged views and fall back to native bindings when the index cannot be created. Ignore `/Source/UapkgIndex` in Git or set `install.shardIndexing` to `false` and reinstall to disable indexing.

  Set `"vendor": true` in a project manifest to commit managed sources and portable Unreal bindings. Teammates can build directly from a checkout. With an installed CLI, `uapkg vendor verify` checks the snapshot offline and `--index` regenerates local navigation.

  The launcher runs `uapkg vendor verify` and `uapkg vendor verify --index` offline using an already installed CLI, without attempting a download.

  Recover missing installation receipts from verified locked packages and patches. Keep new forced-switch backups in `.uapkg/preserved/` outside temporary state. Directory links prefer relative symlinks and fall back to Windows junctions when needed.

## 1.10.2

## 1.10.1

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

## 1.9.5

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.5
  - @uapkg/common-schema@1.9.5
  - @uapkg/diagnostics@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies [[`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da)]:
  - @uapkg/diagnostics@1.9.4
  - @uapkg/common@1.9.4
  - @uapkg/common-schema@1.9.4

## 1.9.3

### Patch Changes

- Updated dependencies [[`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a)]:
  - @uapkg/common@1.9.3
  - @uapkg/common-schema@1.9.3
  - @uapkg/diagnostics@1.9.3

## 1.9.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.2
  - @uapkg/common-schema@1.9.2
  - @uapkg/diagnostics@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.1
  - @uapkg/common-schema@1.9.1
  - @uapkg/diagnostics@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.0
  - @uapkg/common-schema@1.9.0
  - @uapkg/diagnostics@1.9.0

## 1.8.3

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.3
  - @uapkg/common-schema@1.8.3
  - @uapkg/diagnostics@1.8.3

## 1.8.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.2
  - @uapkg/common-schema@1.8.2
  - @uapkg/diagnostics@1.8.2

## 1.8.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.1
  - @uapkg/common-schema@1.8.1
  - @uapkg/diagnostics@1.8.1

## 1.8.0

### Minor Changes

- [`9ab2883`](https://github.com/uapkg/uapkg/commit/9ab288386ed034d31c41908e7955594a7a33fb70) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Report command timings, failures, verified package downloads, and successful installations in background batches to the UAPKG registry. Reporting is enabled by default. Set `telemetry` to `false` in global or project configuration, or set `UAPKG_NO_TELEMETRY=1` to disable it. The CLI can exit while a batch is in flight.

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.0
  - @uapkg/common-schema@1.8.0
  - @uapkg/diagnostics@1.8.0

## 1.7.6

### Patch Changes

- Updated dependencies [[`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79)]:
  - @uapkg/diagnostics@1.7.6
  - @uapkg/common@1.7.6
  - @uapkg/common-schema@1.7.6

## 1.7.5

### Patch Changes

- [`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Apply the configured minimum release age when adding a new plugin and its dependencies. A bare `uapkg add` saves the highest eligible stable version that works with the project and reports any newer compatible release held back by age.

  Set `packages.resolution.applyReleaseAgeToNewPackages` to `false` to opt out for newly added plugins and their exclusively new dependencies. Use `--ignore-release-age` to bypass the cooldown for a single command.

- Updated dependencies [[`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4)]:
  - @uapkg/diagnostics@1.7.5
  - @uapkg/common@1.7.5
  - @uapkg/common-schema@1.7.5

## 1.7.4

### Patch Changes

- [`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Apply a configurable minimum release age to implicit plugin resolution and updates. The default is three days. Preserve compatible lockfile entries, support recursive targeted updates, and report releases held back by the cooldown. Registry package versions now require a publication timestamp in Unix seconds.

  Finish CLI progress reporting when an installation completes or fails, and stage extracted plugins on the project volume so installs work across Windows drives.

- Updated dependencies [[`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f)]:
  - @uapkg/common@1.7.4
  - @uapkg/diagnostics@1.7.4
  - @uapkg/common-schema@1.7.4

## 1.7.3

### Patch Changes

- [`eecaa09`](https://github.com/uapkg/uapkg/commit/eecaa09596826befc9be26196306bda7eca49663) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add shared compact duration-string validation and launcher.autoUpdate.minimumReleaseAge configuration with a default of three days, including nested overrides and trace diagnostics.

- Updated dependencies [[`eecaa09`](https://github.com/uapkg/uapkg/commit/eecaa09596826befc9be26196306bda7eca49663)]:
  - @uapkg/common-schema@1.7.3
  - @uapkg/common@1.7.3
  - @uapkg/diagnostics@1.7.3

## 1.7.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.2
  - @uapkg/common-schema@1.7.2
  - @uapkg/diagnostics@1.7.2

## 1.7.1

### Patch Changes

- [`88a9296`](https://github.com/uapkg/uapkg/commit/88a92963fcb4f2055ffa6c6b85c5817c95fdcd74) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add global preferences for automatic launcher and CLI updates. Print launcher notices after command output with a blank line before the footer.

- Updated dependencies []:
  - @uapkg/common@1.7.1
  - @uapkg/common-schema@1.7.1
  - @uapkg/diagnostics@1.7.1

## 1.7.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.0
  - @uapkg/common-schema@1.7.0
  - @uapkg/diagnostics@1.7.0

## 1.6.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.6.0
  - @uapkg/common-schema@1.6.0
  - @uapkg/diagnostics@1.6.0

## 1.5.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.5.1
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
  - @uapkg/common@1.5.0
  - @uapkg/common-schema@1.5.0
  - @uapkg/diagnostics@1.5.0

## 1.4.0

### Patch Changes

- @uapkg/common@1.4.0
- @uapkg/common-schema@1.4.0
- @uapkg/diagnostics@1.4.0

## 1.3.2

### Patch Changes

- Updated dependencies [[`1ac5069`](https://github.com/MaximDevoir/uapkg/commit/1ac5069ecebae08cee60bcc52c40e5c4f948ed07)]:
  - @uapkg/common@1.3.2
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
  - @uapkg/common@1.3.1

## 1.3.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.3.0
  - @uapkg/common-schema@1.3.0
  - @uapkg/diagnostics@1.3.0

## 1.2.0

### Patch Changes

- [`848a0c5`](https://github.com/MaximDevoir/uapkg/commit/848a0c5d9e25aeb69b829a2fd0ca1f78016273bb) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Select the built-in registry by CLI build mode, add explicit Git-owned registry authentication and forced refresh commands, and reject credential-bearing HTTP registry URLs.

- [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Centralize CLI runtime profile selection and isolate development configuration, registry cache, and authentication files from production state.

- Updated dependencies [[`3f4fadb`](https://github.com/MaximDevoir/uapkg/commit/3f4fadbb963d78df7715a5b48350e25dff81575c), [`ed4ab0a`](https://github.com/MaximDevoir/uapkg/commit/ed4ab0a2ade631e882dfa551db1daa7b6031d7b6), [`848a0c5`](https://github.com/MaximDevoir/uapkg/commit/848a0c5d9e25aeb69b829a2fd0ca1f78016273bb), [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f), [`2394f0a`](https://github.com/MaximDevoir/uapkg/commit/2394f0a1f602a654f735d727d06f7e90f236f12f), [`42cce65`](https://github.com/MaximDevoir/uapkg/commit/42cce65960a0e45ef800af0a4f8711b8ee92b065)]:
  - @uapkg/common-schema@1.2.0
  - @uapkg/diagnostics@1.2.0
  - @uapkg/common@1.2.0

## 1.1.10

### Patch Changes

- [`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: sync dependencies

- Updated dependencies [[`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923)]:
  - @uapkg/diagnostics@1.1.10

## 1.1.9

### Patch Changes

- [`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: build before publish

- Updated dependencies [[`4a76025`](https://github.com/MaximDevoir/uapkg/commit/4a7602561ce4585e5b9045684e4a6dd9a155738e)]:
  - @uapkg/diagnostics@1.1.9

## 1.1.8

### Patch Changes

- [`e2c21da`](https://github.com/MaximDevoir/uapkg/commit/e2c21dad6c2164cbf73f35038cb66b4ecbe3a949) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: remove unused README files from uapkg packages

- Updated dependencies []:
  - @uapkg/diagnostics@1.1.8

## 1.1.7

### Patch Changes

- [`c89d066`](https://github.com/MaximDevoir/uapkg/commit/c89d066831e1add8785fe77912222f892927d389) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - ci: OIDC CI Publish Test

- Updated dependencies [[`c89d066`](https://github.com/MaximDevoir/uapkg/commit/c89d066831e1add8785fe77912222f892927d389)]:
  - @uapkg/diagnostics@1.1.7

## 1.1.6

### Patch Changes

- [`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Finish up moving to dedicated Git repo

- [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - bump version

- Updated dependencies [[`3b8964b`](https://github.com/MaximDevoir/uapkg/commit/3b8964b57adac9f7af285642769377d564cce00a), [`407c318`](https://github.com/MaximDevoir/uapkg/commit/407c318ca0d863f9b8b7a534d6d5948569f19d56)]:
  - @uapkg/diagnostics@1.1.6

## 0.1.2

### Patch Changes

- [`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - fix: refactor to replace `uapkg` package with `@uapkg/cli` across dependencies and services

- Updated dependencies [[`9a201d9`](https://github.com/MaximDevoir/ATO/commit/9a201d991610054f0fcde5d3d4e352809af10d9d)]:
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

- [`0bb07e6`](https://github.com/MaximDevoir/ATO/commit/0bb07e62abe70d716019a5089650f829c380a44b) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - feat: add @uapkg/config and @uapkg/log

- Updated dependencies [[`7d9cd65`](https://github.com/MaximDevoir/ATO/commit/7d9cd65d818aecb6409d3ba9fa21d3dd1ce43a30), [`7eb25bc`](https://github.com/MaximDevoir/ATO/commit/7eb25bcf841b17218aa2781befd48de737d82ea9), [`3b9d01a`](https://github.com/MaximDevoir/ATO/commit/3b9d01afb678d003809e92f6457c5c704b4a4f0e)]:
  - @uapkg/diagnostics@0.1.1

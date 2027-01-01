# @uapkg/registry-tools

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

## 1.10.2

## 1.10.1

## 1.10.0

## 1.9.8

## 1.9.7

## 1.9.6

## 1.9.5

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.5
  - @uapkg/common-schema@1.9.5
  - @uapkg/diagnostics@1.9.5
  - @uapkg/package-manifest-schema@1.9.5
  - @uapkg/registry-schema@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies [[`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da)]:
  - @uapkg/diagnostics@1.9.4
  - @uapkg/common@1.9.4
  - @uapkg/common-schema@1.9.4
  - @uapkg/package-manifest-schema@1.9.4
  - @uapkg/registry-schema@1.9.4

## 1.9.3

### Patch Changes

- [`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Link project dependencies to plugin folders on your computer and save reproducible patches for registry and Git plugins. Link and unlink reconcile the project manifest and lockfile. Unlink reinstalls the dependency with the project's current patch. Retry a switch with `--force` to discard unsaved edits in the installed plugin or replace a recognized copy. uapkg preserves other plugins at the install path and automatically excludes generated project state from Git.

  `uapkg list` and `uapkg patch status` show where a project link points. Forced switches identify the plugin they preserve. Patch updates report saved and skipped edits and add a Git attributes rule when needed to preserve the patch's exact bytes.

  Repair a recorded link with `uapkg link <package>`, review a saved diff with `uapkg patch show <package>`, and remove it with `uapkg patch remove <package>`. Link and patch reports group new build output separately from plugin edits. Frozen installs list all local overrides that need to be unlinked.

  Preview a link or unlink with `--dry-run`, including which files a forced switch would discard or keep. New patches choose an available filename automatically. Patch previews show the size of selected binary changes, the complete patch size, and any Git attributes edit needed to save it.

- Updated dependencies [[`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a)]:
  - @uapkg/common@1.9.3
  - @uapkg/package-manifest-schema@1.9.3
  - @uapkg/common-schema@1.9.3
  - @uapkg/diagnostics@1.9.3
  - @uapkg/registry-schema@1.9.3

## 1.9.2

### Patch Changes

- [`bb47d1e`](https://github.com/uapkg/uapkg/commit/bb47d1eca3af496f7be8826b7576931ebacf605d) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Reject project dependency overrides when packing, publishing, or installing plugin artifacts.

- Updated dependencies [[`bb47d1e`](https://github.com/uapkg/uapkg/commit/bb47d1eca3af496f7be8826b7576931ebacf605d)]:
  - @uapkg/package-manifest-schema@1.9.2
  - @uapkg/common@1.9.2
  - @uapkg/common-schema@1.9.2
  - @uapkg/diagnostics@1.9.2
  - @uapkg/registry-schema@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/package-manifest-schema@1.9.1
  - @uapkg/common@1.9.1
  - @uapkg/common-schema@1.9.1
  - @uapkg/diagnostics@1.9.1
  - @uapkg/registry-schema@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.0
  - @uapkg/common-schema@1.9.0
  - @uapkg/diagnostics@1.9.0
  - @uapkg/package-manifest-schema@1.9.0
  - @uapkg/registry-schema@1.9.0

## 1.8.3

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.3
  - @uapkg/common-schema@1.8.3
  - @uapkg/diagnostics@1.8.3
  - @uapkg/package-manifest-schema@1.8.3
  - @uapkg/registry-schema@1.8.3

## 1.8.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.2
  - @uapkg/common-schema@1.8.2
  - @uapkg/diagnostics@1.8.2
  - @uapkg/package-manifest-schema@1.8.2
  - @uapkg/registry-schema@1.8.2

## 1.8.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.1
  - @uapkg/common-schema@1.8.1
  - @uapkg/diagnostics@1.8.1
  - @uapkg/package-manifest-schema@1.8.1
  - @uapkg/registry-schema@1.8.1

## 1.8.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.0
  - @uapkg/common-schema@1.8.0
  - @uapkg/diagnostics@1.8.0
  - @uapkg/package-manifest-schema@1.8.0
  - @uapkg/registry-schema@1.8.0

## 1.7.6

### Patch Changes

- Updated dependencies [[`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79)]:
  - @uapkg/diagnostics@1.7.6
  - @uapkg/common@1.7.6
  - @uapkg/common-schema@1.7.6
  - @uapkg/package-manifest-schema@1.7.6
  - @uapkg/registry-schema@1.7.6

## 1.7.5

### Patch Changes

- Updated dependencies [[`81f20a5`](https://github.com/uapkg/uapkg/commit/81f20a5d2bf4e4ecf825d987266a872537b0c2f4)]:
  - @uapkg/diagnostics@1.7.5
  - @uapkg/common@1.7.5
  - @uapkg/common-schema@1.7.5
  - @uapkg/package-manifest-schema@1.7.5
  - @uapkg/registry-schema@1.7.5

## 1.7.4

### Patch Changes

- [`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Apply a configurable minimum release age to implicit plugin resolution and updates. The default is three days. Preserve compatible lockfile entries, support recursive targeted updates, and report releases held back by the cooldown. Registry package versions now require a publication timestamp in Unix seconds.

  Finish CLI progress reporting when an installation completes or fails, and stage extracted plugins on the project volume so installs work across Windows drives.

- Updated dependencies [[`8b5b4df`](https://github.com/uapkg/uapkg/commit/8b5b4df45655d4f84fdacc290d83d2e14665ed7f)]:
  - @uapkg/common@1.7.4
  - @uapkg/diagnostics@1.7.4
  - @uapkg/registry-schema@1.7.4
  - @uapkg/common-schema@1.7.4
  - @uapkg/package-manifest-schema@1.7.4

## 1.7.3

### Patch Changes

- Updated dependencies [[`eecaa09`](https://github.com/uapkg/uapkg/commit/eecaa09596826befc9be26196306bda7eca49663)]:
  - @uapkg/common-schema@1.7.3
  - @uapkg/common@1.7.3
  - @uapkg/diagnostics@1.7.3
  - @uapkg/package-manifest-schema@1.7.3
  - @uapkg/registry-schema@1.7.3

## 1.7.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.2
  - @uapkg/common-schema@1.7.2
  - @uapkg/diagnostics@1.7.2
  - @uapkg/package-manifest-schema@1.7.2
  - @uapkg/registry-schema@1.7.2

## 1.7.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.1
  - @uapkg/common-schema@1.7.1
  - @uapkg/diagnostics@1.7.1
  - @uapkg/package-manifest-schema@1.7.1
  - @uapkg/registry-schema@1.7.1

## 1.7.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.7.0
  - @uapkg/common-schema@1.7.0
  - @uapkg/diagnostics@1.7.0
  - @uapkg/package-manifest-schema@1.7.0
  - @uapkg/registry-schema@1.7.0

## 1.6.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.6.0
  - @uapkg/common-schema@1.6.0
  - @uapkg/diagnostics@1.6.0
  - @uapkg/package-manifest-schema@1.6.0
  - @uapkg/registry-schema@1.6.0

## 1.5.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.5.1
  - @uapkg/common-schema@1.5.1
  - @uapkg/diagnostics@1.5.1
  - @uapkg/package-manifest-schema@1.5.1
  - @uapkg/registry-schema@1.5.1

## 1.5.0

### Patch Changes

- Updated dependencies [[`9315a6f`](https://github.com/uapkg/uapkg/commit/9315a6fd6f7d56723563dc45c22f278a464aa8f5)]:
  - @uapkg/package-manifest-schema@1.5.0
  - @uapkg/common@1.5.0
  - @uapkg/common-schema@1.5.0
  - @uapkg/diagnostics@1.5.0
  - @uapkg/registry-schema@1.5.0

## 1.4.0

### Patch Changes

- Updated dependencies [ab49fc7]
  - @uapkg/registry-schema@1.4.0
  - @uapkg/common@1.4.0
  - @uapkg/common-schema@1.4.0
  - @uapkg/diagnostics@1.4.0
  - @uapkg/package-manifest-schema@1.4.0

## 1.3.2

### Patch Changes

- Updated dependencies [[`1ac5069`](https://github.com/MaximDevoir/uapkg/commit/1ac5069ecebae08cee60bcc52c40e5c4f948ed07)]:
  - @uapkg/common@1.3.2
  - @uapkg/common-schema@1.3.2
  - @uapkg/diagnostics@1.3.2
  - @uapkg/package-manifest-schema@1.3.2
  - @uapkg/registry-schema@1.3.2

## 1.3.1

### Patch Changes

- [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Internal migration to Vite+

- Updated dependencies [[`1b0e624`](https://github.com/MaximDevoir/uapkg/commit/1b0e624c8f78a1c496cef389838948e94f742c7f), [`2a3f4de`](https://github.com/MaximDevoir/uapkg/commit/2a3f4de35497b34d02414413bc64dafb587044a2), [`3e8fc87`](https://github.com/MaximDevoir/uapkg/commit/3e8fc87e928eabd48315ac71f6030955b322a3b5)]:
  - @uapkg/diagnostics@1.3.1
  - @uapkg/common-schema@1.3.1
  - @uapkg/package-manifest-schema@1.3.1
  - @uapkg/registry-schema@1.3.1
  - @uapkg/common@1.3.1

## 1.3.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.3.0
  - @uapkg/common-schema@1.3.0
  - @uapkg/diagnostics@1.3.0
  - @uapkg/package-manifest-schema@1.3.0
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
  - @uapkg/package-manifest-schema@1.2.0
  - @uapkg/registry-schema@1.2.0
  - @uapkg/diagnostics@1.2.0
  - @uapkg/common@1.2.0

## 1.1.10

### Patch Changes

- [`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - chore: sync dependencies

- Updated dependencies [[`253e64f`](https://github.com/MaximDevoir/uapkg/commit/253e64f0d0e4b18d97c5da3d2bb982de516dc923)]:
  - @uapkg/registry-schema@1.1.10
  - @uapkg/common@1.1.10
  - @uapkg/common-schema@1.1.10
  - @uapkg/diagnostics@1.1.10
  - @uapkg/package-manifest-schema@1.1.10

# @uapkg/lifecycle

## 1.11.12

## 1.11.11

## 1.11.10

### Patch Changes

- Run installation hooks and update Unreal project settings after packages commit. Install reports distinguish prepared plugins from installed ones. If setup fails, the packages stay installed and uapkg explains how to retry.

## 1.11.9

## 1.11.8

### Patch Changes

- Fix temporary directory creation on Windows when long project or temporary paths previously interrupted installation, Git operations or lifecycle hooks.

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

### Patch Changes

- [`b6b3795`](https://github.com/uapkg/uapkg/commit/b6b3795b972432018396d7cfcfc50958571c2a0d) - Resolve CLI `latest` requests against the signed release index and the configured minimum release age, including first installation and repeated launcher setup. The launcher explains cooldown selections on stdout when routine notices are enabled. Use `--min-release-age=0` to bypass the cooldown for one command, or supply a duration such as `12h` to override the release age for both CLI and package selection.

## 1.9.7

## 1.9.6

### Patch Changes

- [`07d52c5`](https://github.com/uapkg/uapkg/commit/07d52c5207f22a862fc6cae84e5857fe947d2860) - Write lockfile-sync reports to the active user profile, print the report path on failure, and retain the 100 most recent reports across projects. Store workspace locks and integration recovery records under the Git-ignored `.uapkg/state/` directory.

  Keep integration ownership in the shareable `.uapkg/integration-ownership.json` file and lifecycle work directories under `.uapkg/state/`. Extract packages in the system temporary directory and recover interrupted workspace updates using staged files and backups under `.uapkg/state/transactions/`.

## 1.9.5

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.5
  - @uapkg/config@1.9.5
  - @uapkg/diagnostics@1.9.5
  - @uapkg/installer@1.9.5
  - @uapkg/integration@1.9.5
  - @uapkg/package-manifest-schema@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies [[`2b7a46a`](https://github.com/uapkg/uapkg/commit/2b7a46a94d5b59489bb50dada7868f8ef085ee5e), [`1bc5954`](https://github.com/uapkg/uapkg/commit/1bc595434a6360a8f21a5c27fb5d18cc501e68da)]:
  - @uapkg/installer@1.9.4
  - @uapkg/diagnostics@1.9.4
  - @uapkg/common@1.9.4
  - @uapkg/config@1.9.4
  - @uapkg/integration@1.9.4
  - @uapkg/package-manifest-schema@1.9.4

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
  - @uapkg/package-manifest-schema@1.9.3
  - @uapkg/config@1.9.3
  - @uapkg/diagnostics@1.9.3

## 1.9.2

### Patch Changes

- Updated dependencies [[`bb47d1e`](https://github.com/uapkg/uapkg/commit/bb47d1eca3af496f7be8826b7576931ebacf605d)]:
  - @uapkg/package-manifest-schema@1.9.2
  - @uapkg/common@1.9.2
  - @uapkg/config@1.9.2
  - @uapkg/diagnostics@1.9.2
  - @uapkg/installer@1.9.2
  - @uapkg/integration@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/package-manifest-schema@1.9.1
  - @uapkg/common@1.9.1
  - @uapkg/config@1.9.1
  - @uapkg/diagnostics@1.9.1
  - @uapkg/installer@1.9.1
  - @uapkg/integration@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.0
  - @uapkg/config@1.9.0
  - @uapkg/diagnostics@1.9.0
  - @uapkg/installer@1.9.0
  - @uapkg/integration@1.9.0
  - @uapkg/package-manifest-schema@1.9.0

## 1.8.3

### Patch Changes

- Updated dependencies [[`f627896`](https://github.com/uapkg/uapkg/commit/f6278969dcfb0b1d46835e074cbcc5e414e79f6f)]:
  - @uapkg/installer@1.8.3
  - @uapkg/common@1.8.3
  - @uapkg/config@1.8.3
  - @uapkg/diagnostics@1.8.3
  - @uapkg/integration@1.8.3
  - @uapkg/package-manifest-schema@1.8.3

## 1.8.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.2
  - @uapkg/config@1.8.2
  - @uapkg/diagnostics@1.8.2
  - @uapkg/installer@1.8.2
  - @uapkg/integration@1.8.2
  - @uapkg/package-manifest-schema@1.8.2

## 1.8.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.1
  - @uapkg/config@1.8.1
  - @uapkg/diagnostics@1.8.1
  - @uapkg/installer@1.8.1
  - @uapkg/integration@1.8.1
  - @uapkg/package-manifest-schema@1.8.1

## 1.8.0

### Patch Changes

- Updated dependencies [[`9ab2883`](https://github.com/uapkg/uapkg/commit/9ab288386ed034d31c41908e7955594a7a33fb70)]:
  - @uapkg/config@1.8.0
  - @uapkg/installer@1.8.0
  - @uapkg/common@1.8.0
  - @uapkg/diagnostics@1.8.0
  - @uapkg/integration@1.8.0
  - @uapkg/package-manifest-schema@1.8.0

## 1.7.6

### Patch Changes

- [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add exact-release permissions for plugin lifecycle scripts and Unreal host integration. Install direct native plugin references, run approved hooks from verified package bytes, and reconcile owned workspace edits across installs and removals. Package authors can generate files during prepack and pin a Node runtime. Pass offline mode through the launcher for lifecycle runtime selection.

  Commands that accept `--registry` use the `default` alias when the option is omitted. If the default registry contains the package and `uapkg.json` names another registry for it, the CLI lists the aliases to choose from.

  Managed Node runtimes refresh release keys from the official Node.js key repository and cache them for offline signature verification. A CLI with this updater can recognize newly authorized signers and revocations without a new UAPKG release.

  Parse Unreal C# rules when applying host integrations. Resolve inherited project targets, honor conditional compilation and using directive order, and give each package's constructor statements a separate local scope.

- Updated dependencies [[`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79), [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e)]:
  - @uapkg/diagnostics@1.7.6
  - @uapkg/installer@1.7.6
  - @uapkg/integration@1.7.6
  - @uapkg/common@1.7.6
  - @uapkg/config@1.7.6
  - @uapkg/package-manifest-schema@1.7.6

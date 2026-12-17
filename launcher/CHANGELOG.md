# uapkg-launcher

## 0.3.16

### Patch Changes

- [`720af9e`](https://github.com/uapkg/uapkg/commit/720af9e1c9f2d70ec295682ece1e31d09b13389e) - Use an installed CLI for `uapkg sync` and skip update checks so projects can regenerate shard bindings offline.

## 0.3.15

### Patch Changes

- [`9c490ef`](https://github.com/uapkg/uapkg/commit/9c490ef81e76c4e8782733ab5f1b6f2e9d3a470f) - Improve Rider navigation and completion for Unreal shards with short, per-module paths to the original source. Installs preserve unchanged views and fall back to native bindings when the index cannot be created. Ignore `/Source/UapkgIndex` in Git or set `install.shardIndexing` to `false` and reinstall to disable indexing.

  Set `"vendor": true` in a project manifest to commit managed sources and portable Unreal bindings. Teammates can build directly from a checkout. With an installed CLI, `uapkg vendor verify` checks the snapshot offline and `--index` regenerates local navigation.

  The launcher runs `uapkg vendor verify` and `uapkg vendor verify --index` offline using an already installed CLI, without attempting a download.

  Recover missing installation receipts from verified locked packages and patches. Keep new forced-switch backups in `.uapkg/preserved/` outside temporary state. Directory links prefer relative symlinks and fall back to Windows junctions when needed.

## 0.3.14

### Patch Changes

- [`fef3a2d`](https://github.com/uapkg/uapkg/commit/fef3a2d883d7606a071aaaa2b00d441ab6204fcb) - Add C++ shards with per-module state, nested dependency resolution, and support for multiple versions within a single Unreal module. `uapkg add` detects shards from registry package records and local manifests. Registry records without `kind` default to plugins. Use `--shard` for Git shards or to require a shard explicitly. The CLI installs registry and Git shards under `Plugins/uapkg/.shards/<name>/<version>-<short-id>/` by default and generates project-specific build bindings.

  Declare permanent local plugin and shard checkouts with `local:`. Frozen installs verify resolution metadata while allowing local source edits. Temporary project overrides now use `link:` or the `link` field. Rename existing `overrides.<name>.local` entries to `link`.

  Use project overrides for both plugins and shards. Match a package name, version range, or exact version to select a registry release, Git source, custom path, or development checkout. Explicit replacements outside a consumer's range produce a warning. Pin, link and patch shards from the CLI, including individual versions of a nested shard.

  The launcher recognizes shard manifests when locating the enclosing project's CLI version.

- [`fef3a2d`](https://github.com/uapkg/uapkg/commit/fef3a2d883d7606a071aaaa2b00d441ab6204fcb) - Develop project-owned plugins and shards together with root `workspaces`, explicit `workspace:` dependencies, and shared default and named `catalog:` entries. Install the project's and member plugins' development dependencies with one version 5 lockfile. Workspace membership leaves the project's Unreal plugin enablement unchanged.

  Use `--workspace <name>` to edit, inspect, run or pack a member. Use `--workspaces` to report, update or run scripts across members. Packing converts references into portable declarations in the archive and preserves the source manifest. The launcher recognizes the new workspace options.

## 0.3.13

### Patch Changes

- [`b6b3795`](https://github.com/uapkg/uapkg/commit/b6b3795b972432018396d7cfcfc50958571c2a0d) - Resolve CLI `latest` requests against the signed release index and the configured minimum release age, including first installation and repeated launcher setup. The launcher explains cooldown selections on stdout when routine notices are enabled. Use `--min-release-age=0` to bypass the cooldown for one command, or supply a duration such as `12h` to override the release age for both CLI and package selection.

## 0.3.12

### Patch Changes

- Install Unreal plugins from Git URLs, branches, and monorepo folders. Pin Git revisions in the lockfile, support plain Unreal plugins, and protect local edits during updates and removal. Add Git dependency declarations to the publishing and registry contracts.

## 0.3.11

### Patch Changes

- [`88bfd99`](https://github.com/uapkg/uapkg/commit/88bfd99ceffe3733cbb3d5c63116a802dbeee7c9) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - The launcher now writes routine update progress and notices to stdout. The CLI repeats update notices on stdout at normal exit. Errors and warnings about yanked or quarantined releases go to stderr.

- [`48d3666`](https://github.com/uapkg/uapkg/commit/48d36662009c934c91edbda3c5a4e1d7b15f7ed9) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Skip optional updates and routine notices for commands such as `--version`, `--json`, and frozen installs. Ordinary commands report slow checks, downloads, and update results on stdout, including in CI and pipes. Automatic checks and downloads share a 60-second network budget. Explicit updates and pinned CLI installs use longer download deadlines.

## 0.3.10

### Patch Changes

- [`2cb1d8a`](https://github.com/uapkg/uapkg/commit/2cb1d8ab4afb7b2e1ed218cdb3d3ff614382cb6c) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Setup prompts you to open a new terminal after updating PATH. When the default CLI is pinned, the setup summary shows where the pin came from and which version `latest` selects, when available.

## 0.3.9

### Patch Changes

- [`6f50ff7`](https://github.com/uapkg/uapkg/commit/6f50ff7245c098b96ad7d41baaf491beed80979a) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Append the launcher directory to PATH when missing and show a one-line command for the current terminal. Warn when another uapkg takes precedence on PATH.

## 0.3.8

### Patch Changes

- [`0a4da3f`](https://github.com/uapkg/uapkg/commit/0a4da3fa75d700eb1b0b2127dfa7db13878efe89) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Install, repair, and remove the standalone launcher with the UAPKG setup program. Windows users can download a native installer, and macOS and Linux users can run the verified-archive shell bootstrap.

## 0.3.7

### Patch Changes

- [`260a6c1`](https://github.com/uapkg/uapkg/commit/260a6c1b175d7ca9c8fe070fa7a651f2de23968f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Include a CycloneDX dependency inventory in CLI tarballs.
  Print the launcher's embedded Cargo dependency inventory with `uapkg launcher --license`, including when offline.

- [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add exact-release permissions for plugin lifecycle scripts and Unreal host integration. Install direct native plugin references, run approved hooks from verified package bytes, and reconcile owned workspace edits across installs and removals. Package authors can generate files during prepack and pin a Node runtime. Pass offline mode through the launcher for lifecycle runtime selection.

  Commands that accept `--registry` use the `default` alias when the option is omitted. If the default registry contains the package and `uapkg.json` names another registry for it, the CLI lists the aliases to choose from.

  Managed Node runtimes refresh release keys from the official Node.js key repository and cache them for offline signature verification. A CLI with this updater can recognize newly authorized signers and revocations without a new UAPKG release.

  Parse Unreal C# rules when applying host integrations. Resolve inherited project targets, honor conditional compilation and using directive order, and give each package's constructor statements a separate local scope.

## 0.3.6

### Patch Changes

- [`00f7ccc`](https://github.com/uapkg/uapkg/commit/00f7cccb2090c6addc43a78e4a8234333c902eef) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Delay automatic launcher and CLI upgrades by a configurable minimum release age, defaulting to three days. Preserve explicit version selection and initial installation, support full publication timestamps with historical UTC dates, and share the compact duration format through configuration schemas.

## 0.3.5

### Patch Changes

- [`3d12fe7`](https://github.com/uapkg/uapkg/commit/3d12fe7ae0e7149d46698f0644983250cd64c706) - Accept additional fields in launcher JSON records and preserve them when updating existing state, while retaining required-field validation and signature, hash, and path checks.

## 0.3.4

### Patch Changes

- [`206e42d`](https://github.com/uapkg/uapkg/commit/206e42db9e11153007e0db79d189ccc6a5048115) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Respect signed release yanks and quarantines, redirect affected CLI selections to healthy previous releases, purge quarantined engines, and recover affected standalone launchers before running commands.

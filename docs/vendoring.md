# Build an Unreal project from a vendored checkout

Vendoring lets a team keep resolved plugins, shards and native build rules in
the game repository. A teammate with the project's Unreal Engine version and
toolchain can open the project and build without uapkg or a package registry.
The tradeoff is a larger repository and source changes to review during updates.

## Prepare the project

Set `vendor` in the root project's `uapkg.json`. It defaults to `false`.

```json
{
  "kind": "project",
  "name": "my-game",
  "version": "1.0.0",
  "vendor": true,
  "dependencies": {
    "inventory": "local:./Plugins/Inventory",
    "serialization": "^1.0.0",
    "pricing": "^2.0.0"
  }
}
```

Run `uapkg install`. Registry and Git packages stay at their normal destinations,
including custom paths. Workspace members and local dependencies remain in
place. Keep all local sources inside the repository and project. Move plugins
that need a mount under `Plugins/` or configure an in-project Unreal plugin
search directory. Remove temporary overrides with `uapkg unlink <package>`.
These checks also apply to transitive dependencies and plugin peers.

Review the project changes before committing. Check the distribution terms
of any third-party sources you intend to share.

| Include in the repository                                                       | Purpose                                                                                     |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Project and member manifests, `uapkg.lock`, patches and project-owned sources   | Dependency declarations and local code                                                      |
| Managed plugins and `Plugins/uapkg/.shards/`, including any custom destinations | Resolved package sources                                                                    |
| `Plugins/uapkg/UapkgShardRules/` and `.uapkg/bindings/shards/`                  | Native Unreal integration for projects using shards, including the hidden ownership markers |
| `Source/UapkgShardRuntime/` when present                                        | Generated modules for runtime shards, including the hidden ownership marker                 |
| `.uapkg/vendor.json`                                                            | Versioned dependency and file integrity inventory                                           |
| `.uapkg/integration-ownership.json` and associated host edits, when present     | Shared ownership of project integration changes                                             |

Commit any other inputs your game needs to build. A checkout does not run
postinstall hooks. Vendoring cannot supply external SDKs or reproduce arbitrary
local side effects of scripts.

## Git configuration

Remove any broad ignore rules for `Plugins/uapkg/` or `.uapkg/` that hide
required files. Also remove any rule hiding `/Source/UapkgShardRuntime/` while
vendoring. Keep these entries in the project's `.gitignore` in both modes.

```gitignore
/.uapkg/state/
/.uapkg/preserved/
/Source/UapkgIndex
```

Exclude Unreal's generated build output. Check for shipped binaries before
ignoring an entire `Binaries/` directory. A directory link can be materialized
as a copy or a plain text file by another checkout, so leave the trailing slash
off `/Source/UapkgIndex`. The local state and backup directories also have
their own ignore rules. Git continues tracking files that were added previously.

Use project `.gitattributes` rules to preserve exact package and generated
bytes even with Git line-ending conversion enabled. For example, adapt these
paths to the actual managed destinations and patch locations.

```gitattributes
/Plugins/uapkg/** -text
/.uapkg/bindings/** -text
/Source/UapkgShardRuntime/** -text
/.uapkg/vendor.json -text
/patches/** -text
```

Vendoring reports ignored required files and potential changes from Git line
endings, encodings or filters when Git is available.
It leaves your project Git files and staging area alone. Existing patch commands
can still add rules for individual patch files. Review `git status`, including
new files, and verify a separate checkout before sharing it.

## Verify offline

With a locally installed CLI, run either command from the project or a subdirectory.

```sh
uapkg vendor verify
uapkg vendor verify --index
```

Both support `--json`. Verification checks dependency inputs, lock pins, patches,
managed file hashes and generated bindings. It validates the checked-in snapshot
against the current checkout. It cannot authenticate an upstream package if
someone has changed both the snapshot and the sources.

`--index` also refreshes the machine-local [Rider navigation files](shards.md#navigate-shard-source)
after verification. It honors `install.shardIndexing`. A missing or stale local
index leaves native builds available. Reopen the solution if Rider selects the
wrong preprocessor branch after its first import.

Neither operation downloads packages, grants installation ownership, changes
project integrations or runs hooks. Normal package management can still need
registry or Git access. Run `uapkg install` before making dependency changes
on a fresh checkout.

## Update the snapshot

Successful `install`, `add`, `remove`, `update` and patch changes refresh the
snapshot. Capture intentional edits to installed code with
`uapkg patch update <package>`. A modified managed source prevents a clean
snapshot. Local and workspace source edits remain developer-owned. When a local
or workspace shard gains or loses a C++ source file, run [`uapkg sync`](shards.md#refresh-c-sources-offline)
and commit the refreshed bindings and runtime wrappers. Sync works offline
without installation receipts. It verifies the snapshot inputs before writing
generated files and leaves the inventory and lockfile unchanged.

To stop vendoring, remove `vendor` or set it to `false` and run `uapkg install`.
This switches the generated native bindings back to local state. Review the
generated removals and adjust Git tracking for managed packages yourself.

## Recover a completed installation

Keep `uapkg.lock`, manifests and patches. If `.uapkg/state/` is lost, run
`uapkg install --dry-run` to preview recovery, then `uapkg install` or
`uapkg install --frozen`. Temporary link overrides still prevent frozen installs.

Recover the original graph before moving or removing a shard. If you already
edited dependencies, restore their previous declarations first. Without the
installation records, uapkg refuses to remove an unowned shard directory and
keeps the existing generated runtime modules in place.

uapkg verifies registry or Git sources, reapplies locked patches in staging,
and compares the expected files with the existing installations. It restores
missing receipts only for matching packages and links. It leaves unrelated
build output unowned. Even `--force` cannot adopt an unverifiable installation.
If verification fails, preserve your edits, restore the locked files or move
the conflicting directory aside and retry.

Losing activation records can cause previously approved hooks to run once
again. Use `--ignore-scripts` to skip hooks and integrations during installation.
Recovery never restores permissions from the vendor inventory.

Never clear state while an operation is in progress or after an interruption.
Rerun the interrupted command so uapkg can use its journal and rollback copies.
Deleted journals and unsaved edits cannot be reconstructed from a lockfile.
New forced-switch backups live in `.uapkg/preserved/`. Check the older
`.uapkg/state/preserved/` location for existing backups before removing state.

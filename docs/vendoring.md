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
place. Keep all local sources inside the project and commit them with the
game. Use real directories for local dependencies. A junction or symlink
back into the project still depends on one machine's filesystem.

Unreal must discover local plugins directly. If a plugin needs a
[mount](plugin-mounts.md), move it under `Plugins/` or add its in-project
parent to `AdditionalPluginDirectories` in the `.uproject` file. Remove
temporary overrides with `uapkg unlink <package>`. These checks also apply
to transitive dependencies and plugin peers.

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

If verification reports `VENDOR_FINALIZATION_PENDING`, [finish the interrupted
update](#finish-an-interrupted-inventory-update) first. For
`VENDOR_VERIFY_FAILED`, check the reported file or dependency. On a fresh
checkout, check that Git included the required files and preserved their bytes.

`--index` also refreshes the machine-local [Rider navigation files](shards.md#navigate-shard-source)
after verification. It honors `install.shardIndexing`. A missing or stale local
index leaves native builds available. Reopen the solution if Rider selects the
wrong preprocessor branch after its first import.

Neither operation downloads packages, grants installation ownership, changes
project integrations or runs hooks. Normal package management can still need
registry or Git access. Run `uapkg install` before making dependency changes
on a fresh checkout.

## Update the snapshot

Successful `install`, `add`, `remove` and `update` commands refresh the snapshot.
Capture intentional changes to managed sources one package at a time.

On a fresh checkout, run `uapkg install --frozen` with the package sources
available before editing managed files. This creates the local installation
receipts that patch capture requires. If you already edited a file, save a copy
outside the project, restore the locked files and run the frozen install.
Reapply your edits only after installation succeeds.

This example previews and saves edits to the installed `serialization`
package, then checks the updated snapshot.

```sh
uapkg patch update serialization --dry-run
uapkg patch update serialization
uapkg vendor verify
```

Include all intended source changes in the patch. If you exclude an edit
or have changes in another managed package, save those edits separately
and restore the original files before capturing this patch. Saving or
removing a patch refreshes the generated bindings and inventory. Review
the updated managed files, patch, project manifest, lockfile and generated
outputs together.

Local and workspace source edits remain developer-owned. When a local
or workspace shard gains or loses a C++ source file, run [`uapkg sync`](shards.md#refresh-c-sources-offline)
and commit the refreshed bindings and runtime wrappers. Sync works offline
without installation receipts. It verifies the snapshot inputs before writing
generated files and leaves the inventory and lockfile unchanged.

To stop vendoring, remove `vendor` or set it to `false` and run `uapkg install`.
This switches the generated native bindings back to local state. Review the
generated removals and adjust Git tracking for managed packages yourself.

## Finish an interrupted inventory update

uapkg records pending work under `.uapkg/state/transactions/` when it saves
project files. It publishes `.uapkg/vendor.json` after installation hooks and
integrations succeed, using the final lockfile including any Node.js pins.
Patch saves, permission approvals and workspace packing also keep the inventory
in sync when they change the lockfile. Disabling vendoring records the removal
of the previous inventory.

An install can save `uapkg.lock` and then report `VENDOR_SNAPSHOT_FAILED`.
A patch command can likewise report that it saved the patch but could
not refresh the inventory. Keep `.uapkg/state/` intact. While the update
is pending, `uapkg vendor verify`, `uapkg sync`, their `--index` variants
and install previews report `VENDOR_FINALIZATION_PENDING`.

If the inventory is current but an installation or manifest update still
needs recovery, sync reports `SHARD_SYNC_FAILED`. Verification and install
previews report `WORKSPACE_RECOVERY_FAILED`. Follow the
[installation recovery instructions](../README.md#if-an-install-fails)
before retrying.

1. Correct the reported problem. If a hook failed, follow its lifecycle
   retry instructions. If the project or lockfile changed after the inventory
   was prepared, save your new edits separately and restore the expected inputs.
2. For a conflicting inventory file, move the file named in the error
   outside the project. Recovery checks file identity as well as contents,
   so replacing the file with an identical copy can still cause a conflict.
   `--force` preserves the conflicting file.
3. Run `uapkg install`, or `uapkg install --frozen` if the locked inputs are
   current. uapkg rechecks the project before completing the inventory update.
4. If vendoring is still enabled, run `uapkg vendor verify` before sharing the
   checkout. If you disabled it, confirm that `.uapkg/vendor.json` was removed.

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
Follow the reported retry instructions so uapkg can use its journal and rollback copies.
Deleted journals and unsaved edits cannot be reconstructed from a lockfile.
New forced-switch backups live in `.uapkg/preserved/`. Check the older
`.uapkg/state/preserved/` location for existing backups before removing state.

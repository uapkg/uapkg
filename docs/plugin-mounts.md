# Sharing a local Unreal plugin between games

Two games can build the same plugin against different dependencies. If both
games link the **entire** plugin directory, Unreal can write one game's DLLs,
module manifests and generated headers into the other game's build. A plugin
mount gives each game its own physical plugin directory while keeping source
and asset edits live.

Put `GameA/`, `GameB/` and `Shared/` in the same parent
directory. The plugin's `Inventory.uplugin` and `uapkg.json` live in
`Shared/Inventory/`, outside both games' plugin search paths. In each
game's `uapkg.json`, add the checkout to `dependencies`. For example, GameA
can use this manifest.

```json
{
  "kind": "project",
  "name": "game-a",
  "version": "1.0.0",
  "dependencies": {
    "inventory": "local:../Shared/Inventory"
  }
}
```

Run `uapkg install` in each game. With the default install path, Unreal finds
`Plugins/uapkg/inventory/Inventory.uplugin` in each project. Both mounts link
`Source/` to the shared plugin's source directory. Each game has its own
`Binaries/` and `Intermediate/` directories under `Plugins/uapkg/inventory/`.

To use a custom destination, set the `inventory` dependency to
`{ "local": "../Shared/Inventory", "path": "Plugins/Team/Inventory" }`.
The source checkout stays in the same place. Keep the generated plugin
directory out of Git, including at a custom destination.

## Which plugins get a mount?

For a `local:` dependency, Unreal uses a plugin already visible under
`Plugins/` or an entry in the project's `AdditionalPluginDirectories` in place.
This includes an explicitly declared directory alias under `Plugins/`. An
external checkout exposed this way still receives Unreal's build outputs.
If uapkg reports `PLUGIN_LINK_VISIBLE`, check both the project's search paths
and any manual links. To isolate the checkout, remove the extra search path
or alias, reference the original checkout outside those paths and run
`uapkg install` again.

An explicitly consumed `workspace:` plugin outside Unreal's search paths gets
a mount. Workspace membership alone leaves the plugin in place.

Use a checkout on the same drive as the project. uapkg prefers relative
directory symlinks and can use absolute junctions on Windows when symlink
creation requires additional privileges. Avoid manually linking the plugin
root. For [vendoring](vendoring.md), use an in-project checkout that Unreal
can discover directly and remove temporary links. These rules apply to
Unreal plugins. Local [shards](shards.md) use the checkout directly.

## Avoid duplicate plugins with temporary links

For a registry or Git dependency, `uapkg link inventory ../Shared/Inventory`
creates a temporary mount. Keep the checkout outside Unreal's search paths.
If Unreal can also find another `Inventory.uplugin`, it can select that copy
and bypass the game's isolated build directories.

For temporary links, `link`, `install` and `sync` report
`PLUGIN_LINK_DUPLICATE_VISIBLE` and stop if they find another plugin with
the same descriptor filename. Matching ignores case, package name and version.
The check follows junctions and symlinks under `Plugins/` and
`AdditionalPluginDirectories`. It skips `Content/` subdirectories and
stops descending when it finds a plugin descriptor. The same check applies
to previews and `--force`.

If you see this diagnostic, check the listed paths. For example, if
`Plugins/Manual` is a junction to `../Shared/Inventory`, remove only that
junction and keep the checkout. Remove any extra search entry or move a
separate conflicting plugin outside the search paths. Retry the command.

To return to the release, run `uapkg unlink inventory`. Unlink treats a
duplicate as a warning so it can restore the release. If a search directory
is unreadable, unlink warns with `PLUGIN_LINK_DISCOVERY_FAILED`. uapkg leaves
your junctions and search entries alone. Resolve any remaining warning
before building so Unreal loads the intended plugin.

## Developer files and generated files

| In the developer checkout                                                           | In each game's managed mount                            |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `Source`, `Content`, `Config`, `Resources`, `Shaders`, `Localization`, `ThirdParty` | Links to the developer directories                      |
| Ordinary custom folders such as `Data`, `Schemas` and `Build`                       | Links after checking for nested plugins and build trees |
| Plugin descriptor, package manifest and other ordinary root files                   | Managed copies                                          |
| `Binaries/ThirdParty`                                                               | Managed copies of SDK files                             |
| Other files in `Binaries`                                                           | Only SDK inputs explicitly declared by the plugin       |
| `Intermediate`, `Saved`, `DerivedDataCache`                                         | Game-specific outputs                                   |
| Dot-prefixed entries and `node_modules` at the plugin root                          | Omitted                                                 |

Edit the original checkout. Edits made through a linked folder also change
the original files for every consumer. The CLI does not hash the contents of
live source and asset trees. If a custom build step writes into a linked
folder, those writes are shared too. Direct generated output into the game's
`Intermediate/` or `Binaries/` directory.

Direct mount inputs must be regular files or physical directories. Keep custom
folders free of links, nested Unreal projects, other plugins and generated
build trees. Avoid names that differ only in case. Always point dependencies
at the original checkout and pack from that checkout.

Inside `Platforms/<platform>/`, the same rules separate SDK inputs and live
source directories from game outputs. The platform directory itself belongs
to the game. Use the Unreal naming convention `Inventory_<platform>.uplugin`
for an extension descriptor there.

## Declaring additional SDK files

An SDK under `Binaries/ThirdParty/` needs no declaration. To supply SDK files
in other binary directories, the plugin author can add `mount.inputs` to
the **plugin's** `uapkg.json`.

```json
{
  "kind": "plugin",
  "name": "inventory",
  "version": "1.0.0",
  "mount": {
    "inputs": ["Binaries/Win64/InventorySDK.dll", "Binaries/Linux/InventorySDK"]
  }
}
```

Use exact, case-matching relative paths with forward slashes. Each declared
file or directory must exist. Paths can start with `Binaries/` or
`Platforms/<platform>/Binaries/`. Name an individual SDK file or a dedicated
SDK directory. A declared directory must not contain Unreal outputs such as
`UnrealEditor.modules` or `UnrealEditor-Inventory.dll`. Local mounts are for
developer checkouts. A precompiled-only Unreal module requires a separate
distribution workflow.

These declarations control local mounts. The plugin's build rules still
control linking and staging. Check the contents of the package archive
separately when publishing.

## Keeping each game current

| Change                                                                        | Next step in the game                       |
| ----------------------------------------------------------------------------- | ------------------------------------------- |
| Edit, add, rename or remove ordinary C++ files in a linked source folder      | Build normally                              |
| Change assets under a linked content folder                                   | Use the usual Unreal asset workflow         |
| Add, remove or rename a top-level folder, including the first `Source/`       | Run `uapkg sync`                            |
| Change a copied SDK file or an ordinary root file                             | Run `uapkg sync`                            |
| Change a local or workspace plugin descriptor, dependencies or `mount.inputs` | Run `uapkg install` and review the lockfile |
| Change a dependency source, install path or workspace membership              | Run `uapkg install`                         |

Run `uapkg sync` in **each consuming game**. It works offline with the
installed graph, even in a plugin-only project with zero shards. It refreshes
changed copies and directory links while keeping existing game build outputs.
It leaves `uapkg.json` and `uapkg.lock` intact, skips registry requests, and
runs no install hooks or host integration. `uapkg sync --json` includes
`data.mounts` when at least one mount changes. To refresh the game and resolve
its dependencies together, run `uapkg install`.

A frozen install checks a local plugin's descriptor and `mount.inputs`
declaration against the lockfile. Changing an SDK file's contents alone
leaves the lock intact. Close the Editor if it has an SDK file locked.
Rebuild or restart Unreal as needed after refreshing inputs.

## Temporary development links and patches

`uapkg list` reports the active checkout and flags stale inputs. In
`uapkg list --json`, look for `data.plugins.inventory.link.needsSync`.
Use `uapkg sync` to refresh the linked plugin offline. Running
`uapkg link inventory` again also refreshes the recorded checkout or
reconnects a missing mount. Use `uapkg install` if plugin dependencies,
shard bindings or host integration need updating. Temporary links can
use dependencies already in the graph. Use `local:` when the checkout
must supply new dependencies. For a plain Git plugin without a manifest,
supply both the package name and checkout path when creating a link.
Place SDK inputs under `Binaries/ThirdParty/` to include them automatically.

The upstream registry version or Git pin stays in `uapkg.lock`. While the
link is active, a saved `.patch` file stays suspended. Edit the checkout
directly. `uapkg patch status inventory` reports the link and patch state.
Use `uapkg unlink inventory --dry-run` to preview restoring the managed
package, then `uapkg unlink inventory` to restore it and apply the declared
patch. Unlink before a frozen install.

## Ownership and recovery

**uapkg generates and maintains the ownership records automatically.** The
project receipt under `.uapkg/state/` identifies the installation. Inside the
plugin directory, `.uapkg-mount.json` records the checkout, destination,
directory identities, links and copied file hashes. Leave these records
untouched. The optional `mount.inputs` setting describes SDK files only.

### Recover an interrupted refresh

Keep `.uapkg/state/` intact in the affected game. If an installation was
interrupted, run `uapkg install` to finish recovery. Both `uapkg sync` and
`uapkg sync --index` refuse to refresh mounts while recovery is pending.
If only an offline refresh was interrupted, retry `uapkg sync`.
If a mounted entry or a recovery backup changed during the interruption,
`PLUGIN_MOUNT_RECOVERY_CONFLICT` names the plugin and the path uapkg preserved.
Even `install --force` stops at this conflict.

- For a **mounted entry**, move the reported file or directory outside Unreal's
  search paths to save your changes. For a directory link, move only the link.
- For a **recovery backup**, save your edits elsewhere and restore the original
  backup at the reported path. If you edited the backup in place, restore
  the original contents in that same file. Recovery checks both file identity
  and contents, so a new file with identical bytes can still fail the check.

Run `uapkg install` again, then apply any edits you want to keep to the
original checkout. In JSON output, the diagnostic's `data` includes
`packageName`, `path` and `entry` (`mounted` or `backup`).

### Repair a completed installation

- If a managed copy or child link is missing but its records are intact,
  run `uapkg sync` to recreate it from the checkout.
- If project state is lost after a completed install, keep the manifest,
  lockfile, patches and mount marker. Preview with `uapkg install --dry-run`,
  then run `uapkg install`. A matching mount can recover its receipt.
- If uapkg reports edited copies or redirected links, save any edits separately
  and move conflicting entries outside Unreal's search paths before retrying.
  If the root cannot be verified, move the whole plugin directory aside.
  Avoid writing through any remaining checkout links. `--force` cannot
  establish ownership of an unverified mount.

When removing or switching a mount, uapkg detaches owned directory links
and leaves the checkout intact. If it needs to retain extra files, such as
local notes or Unreal build outputs, it reports a backup under `.uapkg/preserved/`.
Review that directory before deleting backups. Keep it out of Git.

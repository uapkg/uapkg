# Workspaces and catalogs

Use a workspace when a game and its plugins or shards are developed together.
Each package owns its dependency declarations. The project's `uapkg.json` selects
members and defines any shared catalogs. One `uapkg install` resolves them together.

## Start with the game

Put this manifest next to the game's `.uproject` file.

```json
{
  "kind": "project",
  "name": "orbit",
  "version": "1.0.0",
  "workspaces": ["Plugins/Game/*", "Shards/*", "!Plugins/Game/Scratch"],
  "catalog": {
    "counter": "^2.0.0",
    "pricing": "workspace:^",
    "serialization": {
      "git": "https://example.org/studio/serialization.git",
      "branch": "main"
    }
  },
  "catalogs": {
    "legacy": { "counter": "^1.0.0" }
  },
  "dependencies": { "inventory": "workspace:*", "counter": "catalog:legacy" }
}
```

Create a plugin manifest at `Plugins/Game/Inventory/uapkg.json`, next to
`Inventory.uplugin`.

```json
{
  "kind": "plugin",
  "name": "inventory",
  "version": "1.4.0",
  "dependencies": { "serialization": "catalog:", "counter": "catalog:", "pricing": "catalog:" },
  "scripts": { "test": "node scripts/test.js" }
}
```

The shard at `Shards/Pricing/uapkg.json` can opt into the same version of Counter.

```json
{
  "kind": "shard",
  "shardType": "embedded",
  "name": "pricing",
  "version": "1.2.3",
  "dependencies": { "counter": "catalog:" },
  "build": { "privateShards": ["counter"] }
}
```

The game uses Counter v1. Inventory and Pricing use v2. If Counter is an
embedded shard, the direct and nested uses of v2 share C++ state within one
Inventory module. Other modules have separate state. Each module still calls
`Uapkg.AddShard` for its direct shards. Refer to the [shard authoring guide](shards.md)
for the required files and module build rules.

## Choose member directories

- Use project-relative directories with forward slashes. `*` matches one
  directory component and `**` can span multiple levels. A leading `!` excludes
  paths from every positive pattern. Prefer a narrow pattern for large projects.
- Patterns run in declaration order. Matches within a pattern are sorted and
  the first match for each directory wins. Only directories with a regular
  `uapkg.json` can participate. Each member must have a unique package name
  and use `kind: "plugin"` or `kind: "shard"`. Nested projects, invalid member
  manifests and duplicate names are errors.
- Membership stays inside the project. Discovery skips directory links and
  junctions. Declare an external checkout with `local:../Shared/Inventory`.
  uapkg resolves the dependencies of both local packages and workspace members.
- The root manifest owns all modules in the project's `Source/` directory.
  Game, Editor, Server and Client modules need no additional manifests.
- Discovery skips `Plugins/uapkg/`, the shard cache, managed custom destinations,
  generated state and build output. Wildcards skip these locations silently.
  Explicit entries such as `Source/*` or `Plugins/uapkg` produce a non-blocking
  warning during workspace operations. A literal path with no member manifest
  also produces a warning. Unrelated commands such as `uapkg whoami` skip discovery.

## Declare each dependency

A workspace member can be developed without making it a dependency of the game.
Use `workspace:` to require the package with that name and kind from this project.
Missing members, incompatible ranges and self-references fail resolution.
In `dependencies` a registry range still requests the registry source.
A version-only plugin peer can use a compatible workspace member. Use an explicit
`workspace:` peer when that member is required. A plugin name must resolve
to a single source and version for the project. Shards can have multiple versions.

Use `catalog:` or `catalog:default` to look up the dependency name in `catalog`.
Use `catalog:legacy` to select `catalogs.legacy`. Only the root project can
define catalogs. An entry may be a registry range, a registry object, a Git
source or a `workspace:` selector. Put custom destinations in the project's
overrides. Catalogs reject local files, links, install paths and references to
other catalogs. Only referenced entries are resolved.

Both protocols work in the dependency maps allowed by the package kind.
Projects and plugins can mix plugins and shards in `dependencies`.
Shards can depend only on shards. Peer dependencies must be plugins. There is no implicit inheritance
of dependencies from the project.

## Install and enable plugins

Run `uapkg install` at the root or inside a member. It resolves all members,
including optional plugins, and writes one `uapkg.lock` in the game directory.
Unreal uses plugins under `Plugins/` or a configured `AdditionalPluginDirectories`
path directly. In the example above, Unreal builds Inventory in
`Plugins/Game/Inventory/`.

If you keep Inventory in `Packages/Inventory/` outside Unreal's search paths,
include `Packages/*` in `workspaces`. The project's `workspace:*` dependency
then gives Inventory a [project-owned plugin directory](plugin-mounts.md)
at `Plugins/uapkg/inventory/` by default. Membership alone creates no mount.
Removing a reference or membership leaves the checkout intact.

Edit the member in `Packages/Inventory/`. The mount links to the member's
`Source/` and `Content/` directories, while Unreal writes build products
inside the mount. Run `uapkg sync` after adding a top-level folder or updating
a copied SDK file. This also works offline in workspaces without shards.
Run `uapkg install` after changing the plugin descriptor, dependencies or
[`mount.inputs`](plugin-mounts.md#declaring-additional-sdk-files).

Membership alone never enables a plugin in the project's `.uproject`. To make a
workspace plugin a direct project dependency, add it to the project's
`dependencies`. Unreal module dependencies and plugin descriptor requirements
still apply. A package used only by members can run a permission-approved
postinstall hook. Its project integration stays inactive unless the package
also belongs to the host dependency graph.

A plugin peer constrains the single version available to the workspace. For example,
if one member needs `"peerDependencies": { "tools": "^1" }` and the host needs
`"tools": "^4"`, resolving the workspace fails even if the member is disabled.
Use compatible ranges or keep incompatible tools in separate projects.

Commit the root and member manifests and root lockfile. Workspaces and catalogs
use lockfile format 5. It records portable member paths, versions, metadata
hashes, typed dependencies, shard instances and the catalog selections in use.
A frozen install verifies those inputs. You can edit ordinary C++ files without
refreshing the lock. After changing membership, used catalog entries or
resolution metadata, run a normal install and review the new lockfile.
Keep generated state under `.uapkg/state/` out of version control.

## Target a member

Inside a member, commands that take a member target default to that package.
From anywhere in the workspace, pass its package name to `--workspace`.
A single-member edit updates that manifest and the shared project lockfile.
Run these examples from the project directory.

```sh
uapkg add inventory
uapkg add pricing@workspace:^ --workspace inventory
uapkg add counter@catalog:legacy --workspace inventory
uapkg remove counter --workspace inventory
uapkg list --workspaces --json
uapkg why counter --workspace inventory
uapkg outdated --workspaces
uapkg update --workspace inventory --dry-run
uapkg update --workspaces
uapkg run test --workspaces --if-present
uapkg pack --workspace inventory
```

| Command                                    | Selection                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `install`                                  | Entire workspace, including when run inside a member                    |
| `add`, `remove`, `pack`                    | One package, optionally selected with `--workspace <name>`              |
| `list`, `why`, `outdated`, `update`, `run` | One member with `--workspace <name>` or all members with `--workspaces` |

A bare `add inventory` saves `workspace:*` if there is a matching member.
Request a catalog explicitly when adding a new catalog dependency. A targeted
update can move a shared pin for all consumers. Edit the root catalog to change
its range. Updating by name preserves the written protocol.

`run --workspaces` visits members in discovery order and excludes the root.
Each script runs from its package directory with `INIT_CWD` set to the original
invocation directory. It stops at the first failure and returns that exit code.
Use `--if-present` to skip packages missing the script. Use `--project` to run
the root script from inside a member. Script listing and dry runs support
`--json`. Arguments after `--` are forwarded to the script.

## Pack for distribution

Packing a member expands references in the archive's `uapkg.json`. The authored
manifest stays unchanged. For a member at version `1.2.3`, these declarations
produce the following public ranges.

| Source declaration                           | Archive declaration                                       |
| -------------------------------------------- | --------------------------------------------------------- |
| `workspace:*`                                | `1.2.3`                                                   |
| `workspace:^`                                | `^1.2.3`                                                  |
| `workspace:~`                                | `~1.2.3`                                                  |
| `workspace:^1.0.0`                           | `^1.0.0`, after verifying the member version satisfies it |
| `catalog:` for Counter in this example       | `^2.0.0`                                                  |
| `catalog:` for Pricing in this example       | `^1.2.3`                                                  |
| `catalog:` for Serialization in this example | The declared Git source                                   |

Publish referenced member versions where consumers can resolve them.
Registry archives and Git dependencies must already contain portable declarations.
A Git checkout of an unexpanded workspace manifest cannot supply a distributed
package. Local dependencies cannot be packed. Nested member packages and
uapkg-generated state stay outside the archive. Use a package's `.uapkgignore`
to exclude its Unreal `Binaries/` and `Intermediate/` directories when shipping
source only.

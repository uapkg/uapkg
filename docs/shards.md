# Shards for Unreal Engine

A shard is a C++ source package that a module compiles privately. It can have headers,
implementation files and dependencies on other shards. A shard has no Unreal module,
plugin descriptor, reflected types, assets or automatic lifecycle hooks. Use a plugin
when consumers need those features or a single shared runtime service.

## Author a shard

In a new folder, run `uapkg init --kind shard --name common`. Add the public entry
header at `include/shard.h`. Use relative includes for other headers. Put all externally
linked definitions inside `UAPKG_SHARD_NAMESPACE` so uapkg can isolate each compiled instance.

```cpp
#pragma once

namespace UAPKG_SHARD_NAMESPACE {
    int NextCounter();
}
```

For compiled code, create `src/Counter.cpp`. Header-only shards can omit `src/`.

```cpp
#include "../include/shard.h"

namespace UAPKG_SHARD_NAMESPACE {
    int NextCounter() {
        static int Count = 0;
        return ++Count;
    }
}
```

Keep engine and standard library includes outside the namespace. Use `#pragma once`
on every header. Avoid global aliases, shared include guards, global macros, exported C
symbols and Unreal registrations. Namespace isolation requires cooperation from the
author. uapkg does not rewrite C++ declarations or change the ownership of engine globals.

## Consume it from a project or plugin

Add a shard with one of these commands from the folder containing your manifest.

```sh
uapkg add ../Common
uapkg add common@^2
uapkg add --shard https://example.com/team/common.git --branch main
```

For a registry package, `add` reads the top-level `kind` alongside `name`, `packageSource`
and `versions`. Set `"kind": "shard"` once for the entire package. All versions share
that kind. Records with `"kind": "plugin"` or no `kind` describe plugins, even when
their versions depend on shards. A bare `uapkg add common` saves a caret range in
`shards` for the selected shard version.

For a local folder, `add` reads the checkout's `uapkg.json`. For either a registry
package or a local folder, passing `--shard` explicitly rejects plugins. Git URLs
still need `--shard` for shards and accept a branch or full commit and an optional
subdirectory. Explicit local sources are read directly. Projects pointing to the same
checkout see the same source edits.

In each consuming module's `.Build.cs` constructor, add one call per direct shard.

```csharp
Uapkg.AddShard(this, "common", ConditionalAddModuleDirectory);
```

In a private source file, include its generated header and call the public function.

```cpp
#include "uapkg/common.h"

int NextInventoryId() {
    return uapkg::common::NextCounter();
}
```

For a name such as `super-common-methods`, the header is
`"uapkg/super-common-methods.h"` and the alias is `uapkg::super_common_methods`.
The alias drops an initial `@`, replaces runs of hyphens and slashes with an underscore,
and prefixes an underscore for leading digits and C++ keywords. Choose distinct aliases
within each direct dependency list. Keep shard types out of public module interfaces.

A [workspace](workspaces.md) can contain plugin and shard packages. Each member
explicitly declares the shards it uses. For example, a plugin can reference a
project-owned shard with `"pricing": "workspace:^"` and a centrally chosen range
with `"counter": "catalog:legacy"` in its `shards` map. The same
`Uapkg.AddShard` call works for either source. The project manifest owns
`Source/` modules. Membership never grants access to the project's other shards.

## Nested versions and state

A shard named `pricing` can declare another shard in its own manifest.

```json
{
  "kind": "shard",
  "name": "pricing",
  "version": "1.0.0",
  "shards": { "common": "^2.0.0" }
}
```

Use the child through the generated `deps` alias inside the parent namespace.

```cpp
#pragma once

namespace UAPKG_SHARD_NAMESPACE {
    inline int NextPriceId() { return deps::common::NextCounter(); }
}
```

If Inventory uses Pricing and Crafting, and Crafting requests Common v1, the same
Inventory module can compile both versions. Add calls for Pricing and Crafting only.
The helper binds each parent to its own children.

- Pricing's v2 counter and Crafting's v1 counter advance independently.
- Two paths to the same resolved Common v2 inside Inventory share a counter. Separate source files in Inventory see that same counter.
- A second Unreal module gets a separate counter even when it uses the same v2 files.
- Static state lasts for the lifetime of its compiled instance. Multiple worlds or tests in the same process and module can share it.

## Override, link or patch one version

Project [overrides](../README.md#override-a-plugin-or-shard) use the same syntax
for plugins and shards. With Pricing on Common v2 and Crafting on v1, the following
rule replaces Pricing's copy and leaves Crafting's copy alone.

```json
{
  "overrides": {
    "common@^2": { "version": "2.3.1", "path": "ThirdParty/CommonV2" }
  }
}
```

A custom path is a single installation directory. Give different instances
distinct destinations. When two requirements resolve to the same source and
version, their consumers share the instance within a module. Forcing both to
one version therefore also merges their counters in that module.

To try a checkout temporarily, use the selector from the override.

```sh
uapkg link "common@^2" ../Common
uapkg list --json
uapkg unlink "common@^2"
```

The build bindings point directly at the checkout while the link is active.
uapkg keeps the underlying version or Git pin, suspends its saved patch and
restores the patched source on unlink. Unlink before a frozen install. Use a
permanent `local:` source instead when a checkout is part of the project layout.

To save a change to the installed v1 source, select the **resolved** version.

```sh
uapkg patch update common@1.0.0
uapkg patch status common@1.0.0
uapkg patch show common@1.0.0
uapkg patch remove common@1.0.0
```

Use the full commit for Git sources. A bare name works for an unambiguous
instance. Patches belong to the project in `patchedDependencies`. Run
`uapkg install` after adding or removing C++ source files to regenerate wrappers.

## Install, update and distribute

Run `uapkg install` in the host project before generating project files or building.
The CLI follows the declared dependency graph and creates a disabled rules-only plugin in
`Plugins/uapkg/UapkgShardRules/`. Its helper reads project-specific bindings and
compiled source wrappers in `.uapkg/state/shards/` by default.
[Vendored projects](vendoring.md) commit these files under `.uapkg/bindings/shards/`
and build directly from a checkout. A consuming plugin requires a host
with these generated rules available when Unreal compiles its build files.

Run `uapkg list --json` for the locked graph and `uapkg why common` for the paths to each version.
Use `uapkg update --shard pricing --recursive` to refresh a dependency and its children,
or `uapkg remove --shard pricing` to remove the direct requirement.
Use `--dry-run --json` to preview these changes.

Registry and Git shards are stored once per resolved source in each project.
The default folder is `Plugins/uapkg/.shards/<name>/<version>-<short-id>/`.
Scoped names keep their scope as a directory.

```text
Plugins/uapkg/.shards/
├── @scope/legacy/1.0.0-761e8fa2/
├── counter/
│   ├── 1.0.0-ab6b5334/
│   └── 2.0.0-3bb7f351/
└── pricing/1.0.0-d3b2bedf/
```

The suffix starts with the first eight hex digits of the full shard ID in
`uapkg.lock`. If two sources would use the same folder, uapkg adds four more
digits at a time until the names are unique. Build rules still refer to the
shard by name. A custom `path` sets the entire installation directory, and
`local:`, `link:` and `workspace:` use their checkouts directly.

For standard installations, keep generated plugin directories out of source control. A changed copy triggers
a warning and remains on disk even after an upgrade. Frozen installs reject
unsaved modifications. Save intentional edits as a patch or copy them into a
separate checkout and switch to a `local:` declaration. Move the edited copy
aside and reinstall to restore its verified contents.

Commit the manifest and lockfile. Distributable packages must use portable registry
or Git dependencies. `uapkg pack` expands workspace and catalog references in the archive, includes
the author's files, and excludes uapkg-generated bindings and cached dependencies.
Add Unreal build output directories such as `Intermediate/` to `.uapkgignore`. Consumers
obtain those dependencies through their own install. Registry support also requires a
registry that understands shard metadata.

## Navigate shard source

Run `uapkg install` in the Unreal project, then open the `.uproject` in Rider.
Let Rider finish loading the Unreal model. Place the caret on a shard method in
a consuming module and press **Ctrl+B** to navigate to its definition. Use
**Ctrl+Space** for completion. The existing `Uapkg.AddShard` call is enough.
You do not need an IDE extension or another edit to the module's build rules.

During project-file generation, UnrealBuildTool gives the editor a separate
view of each consuming module's C++ definitions, include paths and shard sources.
For example, Inventory and Crafting can both use Counter v2 with different
preprocessor definitions. Both views open the **same physical source**. Saving
through either path changes that source for every consumer, including other
projects that use the same local checkout.

The installer reads the project descriptor and the descriptors of resolved
plugins with shards. It creates the following entries in the host project.

| Path                     | Purpose                                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `Source/UapkgIndex`      | One directory link to `.uapkg/state/UapkgIndex`, where the generated indexing modules live.                       |
| `.uapkg/state/i/<key>/s` | A direct link to the shard source for a module and resolved instance. The generated headers sit beside this link. |
| `.uapkg/state/shards/`   | The native build bindings. Editor and Game builds compile these independently of the index.                       |

uapkg prefers relative directory symlinks. On Windows, if the process lacks
symlink privileges, it uses absolute junctions. Nested shards
use sibling paths, so each additional dependency level adds no path components.
Multiple routes to one instance in the same module reuse its link. Unchanged
installs preserve the generated files. A version or source-list change gives the
affected module a new indexing name so the IDE can discard its previous view.

For a standard install, add these lines to the project's `.gitignore`. For
[vendoring](vendoring.md), keep the managed sources and rules plugin tracked.
Leave off the trailing slash on
the link so Git also ignores a symbolic link. uapkg leaves that file untouched.

```gitignore
/Plugins/uapkg/
/.uapkg/state/
/.uapkg/preserved/
/Source/UapkgIndex
```

For CI or a team that wants only native bindings, run these commands at the project root.

```sh
uapkg config set install.shardIndexing false
uapkg install
```

The default is `true`. Re-enable it with `uapkg config set install.shardIndexing true`
and reinstall. On a vendored checkout, `uapkg vendor verify --index` refreshes
only local navigation. The rules plugin consults `.uapkg/state/shard-index/views.json`
during IDE project generation and falls back to native bindings if the map is
missing or stale. Turning indexing off or removing the last shard cleans up owned index
entries. The source directories remain under the usual package ownership rules.
If the project already owns `Source/UapkgIndex`, a link has been replaced, or
links are unavailable, uapkg warns with `SHARD_INDEX_UNAVAILABLE` and keeps
native bindings available. Move a conflicting entry aside only after checking
its contents and run `uapkg install` to retry.

Run `uapkg install` again after adding or removing implementation files or
changing the modules in an Unreal descriptor. If Rider shows stale source after
an external edit, use **Reload All from Disk**. If Rider selects the wrong
conditional branch or stops at a declaration after the first import or a
configuration change, reopen the solution and let the Unreal model finish
loading. An implementation tab can show inspections as **OFF** even when
navigation from a caller works.

## Verify the Unreal integration

The opt-in Windows test exports the Rider project model twice, clearing
`Intermediate/` between exports, and builds and runs both Editor and monolithic
Game fixtures with unity enabled. Set `UAPKG_UNREAL_ENGINE_ROOT` to a UE 5.7 installation directory
containing `Engine`, then run `vp test run UnrealShardBindings.test.ts`.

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
compiled source wrappers in `.uapkg/state/shards/`. A consuming plugin requires a host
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

Keep generated plugin directories out of source control. A changed copy triggers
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

## Verify the Unreal integration

The opt-in Windows test builds and runs both Editor and monolithic Game fixtures
with unity enabled. Set `UAPKG_UNREAL_ENGINE_ROOT` to a UE 5.7 installation directory
containing `Engine`, then run `vp test run UnrealShardBindings.test.ts`.

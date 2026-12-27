# Shards for Unreal Engine

A shard is a C++ source package. Every shard declares `"kind": "shard"` and one
`shardType` in `uapkg.json`. Choose the type based on who should own its state.

| `shardType` | Compilation and state                                                                     | Author namespace |
| ----------- | ----------------------------------------------------------------------------------------- | ---------------- |
| `embedded`  | One copy of each resolved instance per consuming Unreal module                            | `UAPKG_EMBEDDED` |
| `runtime`   | One generated Unreal module per resolved instance, shared across its callers in a process | `UAPKG_RUNTIME`  |

Both kinds can use Unreal APIs. Callers of the same runtime share its static
state, such as a test registry. Each caller can still create its own instances
of a class, such as one inventory per player. See [Choose an owner for runtime state](#choose-an-owner-for-runtime-state).

**Who keeps a stored `UObject` alive?** In either kind of shard, a raw pointer
or `TObjectPtr` in an ordinary C++ field does not keep the object alive on its
own. Use `TWeakObjectPtr` for a cache and check `Get()` before use. If the
object must stay alive, see [UObject references and garbage collection](#uobject-references-and-garbage-collection)
for ownership options.

Both types use `include/shard.h` and optional supporting headers. Put translation units
under `src/`, including subdirectories. An embedded shard can be header-only.
A runtime shard needs at least one `.cpp` file. Both kinds can use existing Unreal
types. Declaring new reflected types in runtime shards requires the
[experimental runtime reflection opt-in](experimental/runtime-shard-reflection.md)
along the entire dependency chain. It is disabled by default. Use a plugin for
asset-facing types, assets, custom module rules, descriptors or installation hooks.
For process-level initialization, see [Runtime lifecycle](#runtime-lifecycle).

## Author a shard

From a new package folder, run one of these commands. The type is required.

```sh
uapkg init --kind shard --shard-type embedded --name common
uapkg init --kind shard --shard-type runtime --name registry
```

The command creates the manifest. Add the source files yourself. This example
implements an embedded counter. For a runtime example, see
[Share state across modules](#share-state-across-modules).

In `include/shard.h`, use relative includes for supporting headers. Keep externally
linked declarations and definitions inside the generated namespace.

```cpp
#pragma once

namespace UAPKG_EMBEDDED {
    int NextCounter();
}
```

For compiled code, create `src/Counter.cpp`. Header-only shards can omit `src/`.

```cpp
#include "../include/shard.h"

namespace UAPKG_EMBEDDED {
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
uapkg add https://example.com/team/common.git --branch main
```

For a registry package, `add` reads the top-level `kind` alongside `name`, `packageSource`
and `versions`. Set `"kind": "shard"` once for the entire package. All versions share
that kind. Records with `"kind": "plugin"` or no `kind` describe plugins, even when
their versions depend on shards. A bare `uapkg add common` saves a caret range in
`dependencies` for the selected shard version.

For a local folder or Git URL, `add` reads the checkout's `uapkg.json`. Git URLs
accept a branch or full commit and an optional subdirectory. Explicit local sources
are read directly. Projects pointing to the same checkout see the same source edits.

### Shipping tests and optional code

Keep tests with the rest of the package source. A plugin can ship ordinary `.cpp`
files in `Source/Inventory/Private/` and a shard can ship them in `src/`.
Declare the libraries they need in `dependencies`. Consumers install these packages
too. Use Unreal's build rules to decide which code a target uses.

For example, to use an `atc` shard in a plugin's automation tests, add it with
`uapkg add atc` and select it in `Inventory.Build.cs`.

```csharp
if (Target.WithAutomationTests)
{
    Uapkg.AddShard(this, "atc", ConditionalAddModuleDirectory);
}
```

Guard the include and test code together in the test translation unit.

```cpp
#if WITH_DEV_AUTOMATION_TESTS
#include "uapkg/atc.h"
// Register the tests here.
#endif
```

For shard-to-shard dependencies, use `build.conditions` with
`withDevAutomationTests` and `privateShards`. For an Editor-only Unreal module,
use the appropriate module type and target checks. A build condition controls
compilation and linking. It does not remove a package from the install graph.
Test the packaged plugin in both Editor and cooked Shipping to catch unguarded uses.

### Plugin peers and version conflicts

Projects and plugins can declare `peerDependencies` for **native plugins**.
For example, a plugin can declare `"peerDependencies": { "tools": "^1.0.0" }`.
uapkg selects a compatible plugin if the host has not declared one and records
the dependency in the lockfile. A version-only peer accepts a compatible plugin supplied by the host
through a registry, Git, a local checkout or a workspace member. A Git plugin
must declare its version to satisfy a range. A peer that specifies a source
still requires that source. Incompatible ranges fail during resolution unless the project
explicitly overrides them. This applies to registry, Git and local packages.

A peer is a required constraint on the one plugin version shared by the project.
It cannot make a test-only plugin optional or permit two incompatible plugin
versions. Use `dependencies` for every shard. Different consumers can resolve
different versions of the same shard.

### Select shards for an Unreal module

In the consuming module's `.Build.cs` constructor, select the direct shards that
module uses. Place the call after your other module dependencies.

```csharp
Uapkg.AddShard(this, "common", ConditionalAddModuleDirectory);
```

For several shards, pass their package names after the callback.

```csharp
Uapkg.AddShards(this, ConditionalAddModuleDirectory, "common", "@acme/pricing");
```

Both forms can appear in the same constructor. Repeated selections and
dependencies reached by several paths compile once per resolved instance.
Declaring a transitive dependency directly also makes its header available to
this module. Use the original package name even when you set a C++ alias.

In a private source file, include its generated header and call the public function.

```cpp
#include "uapkg/common.h"

int NextInventoryId() {
    return uapkg::pkg::common::NextCounter();
}
```

Keep shard types out of public module interfaces.

A [workspace](workspaces.md) can contain plugin and shard packages. Each member
explicitly declares the shards it uses. For example, a plugin can reference a
project-owned shard with `"pricing": "workspace:^"` and a centrally chosen range
with `"counter": "catalog:legacy"` in its `dependencies` map. The same
`Uapkg.AddShard` call works for either source. The project manifest owns
`Source/` modules. Membership never grants access to the project's other shards.

### Request Unreal modules for embedded code

An embedded shard can declare Unreal module requirements under `build`.
For example, this shard links Json for all targets, requests
ImageWrapper for dynamic loading, and adds PropertyEditor only for Editor builds.

```json
{
  "kind": "shard",
  "shardType": "embedded",
  "name": "reporting",
  "version": "1.0.0",
  "build": {
    "privateDependencyModuleNames": ["Json"],
    "dynamicallyLoadedModuleNames": ["ImageWrapper"],
    "conditions": [{ "target": "Editor", "privateDependencyModuleNames": ["PropertyEditor"] }]
  }
}
```

Both types support the same [target filters](#select-dependencies-for-an-unreal-target).
The owning Unreal module receives the matching requirements of every embedded
shard it compiles. Traversal stops at runtime boundaries. A generated runtime
module applies the requirements of its own embedded dependencies.
The dynamic list tells Unreal which modules your code can load. Your code still
loads them through the module manager.

These imports affect the whole consuming Unreal module. An embedded shard disallows
`publicDependencyModuleNames`, `publicDefinitions` and `privateDefinitions`, even
in conditions. Engine modules can expose their own public definitions. Check
your existing module rules for conflicts. A single target cannot both link
and dynamically load the same module.

## Scoped names and aliases

Unscoped packages live under `pkg`. Scoped packages live under `org` followed
by their organization name. A project or shard can depend on `acme` and
`@acme/common` together. Each part uses lowercase letters and digits with
single interior hyphens. The generated C++ identifier replaces each hyphen
with an underscore and prefixes leading digits and C++ keywords with an
underscore. Keep the original package name in includes and `Uapkg.AddShard`.

| Package            | Header                       | Game or plugin                 | Inside another shard          |
| ------------------ | ---------------------------- | ------------------------------ | ----------------------------- |
| `acme`             | `"uapkg/acme.h"`             | `uapkg::pkg::acme`             | `deps::pkg::acme`             |
| `@acme/common`     | `"uapkg/@acme/common.h"`     | `uapkg::org::acme::common`     | `deps::org::acme::common`     |
| `acme-common`      | `"uapkg/acme-common.h"`      | `uapkg::pkg::acme_common`      | `deps::pkg::acme_common`      |
| `@acme/math-utils` | `"uapkg/@acme/math-utils.h"` | `uapkg::org::acme::math_utils` | `deps::org::acme::math_utils` |

For a shorter name, set `alias` in the manifest that declares the dependency.

```json
{
  "dependencies": {
    "@acme/common": { "version": "^2.0.0", "alias": "core" },
    "acme": "^1.0.0"
  }
}
```

Run `uapkg install`. A game module still adds `"@acme/common"` and includes
`"uapkg/@acme/common.h"`. The alias replaces the package namespace for this
consumer. For an embedded function, the game calls `uapkg::core::NextCounter()`.
Another shard with the same declaration calls `deps::core::NextCounter()`.
Other consumers can choose their own aliases while using the same resolved
runtime and state.

Embedded and runtime shards use the same call syntax. For each target,
aliases for dependencies in [`build.publicShards`](#declare-shard-visibility)
are available in both public headers and implementation files. Aliases for
`build.privateShards` are available only in implementation files.

| Dependency                       | Game or plugin                            | Inside another shard                     |
| -------------------------------- | ----------------------------------------- | ---------------------------------------- |
| `common`                         | `uapkg::pkg::common::GetRegistry()`       | `deps::pkg::common::GetRegistry()`       |
| `@acme/common`                   | `uapkg::org::acme::common::GetRegistry()` | `deps::org::acme::common::GetRegistry()` |
| `@acme/common` with alias `core` | `uapkg::core::GetRegistry()`              | `deps::core::GetRegistry()`              |

Choose one C++ identifier starting with a letter. Avoid keywords, double
underscores and the `UAPKG_` prefix. The exact aliases `pkg` and `org` are
reserved. Packages named `pkg` or `org` remain valid and resolve under `pkg`.
Each alias must be unique within the declaring manifest. For Git and
local sources add `alias` beside `git` or `local`. For a workspace or catalog
reference use `{ "version": "workspace:*", "alias": "tools" }` or
`{ "version": "catalog:legacy", "alias": "older_tools" }`.

## Nested versions and state

A shard named `pricing` can declare another shard in its own manifest.

```json
{
  "kind": "shard",
  "shardType": "embedded",
  "name": "pricing",
  "version": "1.0.0",
  "dependencies": { "common": "^2.0.0" },
  "build": { "publicShards": ["common"] }
}
```

Use the child through the generated `deps` alias inside the parent namespace.

```cpp
#pragma once

namespace UAPKG_EMBEDDED {
    inline int NextPriceId() { return deps::pkg::common::NextCounter(); }
}
```

If Inventory uses Pricing and Crafting, and Crafting requests Common v1, the same
Inventory module can compile both versions. Add calls for Pricing and Crafting only.
The helper binds each parent to its own children.

- Pricing's v2 counter and Crafting's v1 counter advance independently.
- Two paths to the same resolved Common v2 inside Inventory share a counter. Separate source files in Inventory see that same counter.
- A second Unreal module gets a separate counter even when it uses the same v2 files.
- Static state lasts for the lifetime of its compiled instance. Multiple worlds or tests in the same process and module can share it.

## UObject references and garbage collection

Unreal manages the lifetime of `UObject` instances in both shard types.
Never `delete` a `UObject`. Release your references and let Unreal collect
unreachable objects. Ordinary C++ members such as `FString` and `TArray` clean
up their own storage when their owner is destroyed.

**Should the object stay alive just because the shard remembers it?** A raw
`UObject*` or a `TObjectPtr` field in a plain C++ class does not keep the object
alive on its own. This also applies to elements of a `TArray` in that class.
For example, a reachable component might store an ordinary C++ inventory
that contains a reflected `USTRUCT`. Unreal cannot automatically traverse
the inventory to reach the struct's `UPROPERTY` references. Passing the
same object through an ordinary C++ function leaves its reflection information
intact. Its lifetime depends on which references Unreal can reach.

| Use case                                       | How to hold the reference                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Use an object during a synchronous call        | Borrow a `UObject*` while the caller guarantees its lifetime.                                   |
| Cache an object owned elsewhere                | Store a `TWeakObjectPtr<T>` and check `Get()` before use.                                       |
| A game or plugin object owns the item          | Mark the reachable owner's `TObjectPtr<T>` with `UPROPERTY()` and pass the object to the shard. |
| A plain C++ owner must keep an object alive    | Use `TStrongObjectPtr<T>` and release it with `Reset()` or by destroying the pointer.           |
| A plain C++ owner must keep a collection alive | Use `FGCObject` to report the references to Unreal.                                             |

The examples below use `CoreUObject`. Declare it in
[`build.privateDependencyModuleNames`](#request-unreal-modules-for-embedded-code)
for embedded code or a runtime that uses existing UObject types without declaring
its own reflected types. Runtime shards with private reflection get `CoreUObject`
automatically. If the runtime exposes engine types from that module in its public
header, use [`build.publicDependencyModuleNames`](#declare-engine-modules-and-runtime-dependencies).

### Cache an item without extending its lifetime

For example, an inventory UI can remember the last selected item while the
game owns it. On the game thread, resolve the weak pointer once per use.
If the item has been destroyed or collected, `Get()` returns `nullptr`.

```cpp
#include "Containers/UnrealString.h"
#include "UObject/Object.h"
#include "UObject/WeakObjectPtrTemplates.h"

namespace UAPKG_EMBEDDED {
    struct FSelection {
        TWeakObjectPtr<UObject> Item;

        FString GetItemName() const {
            if (UObject* Current = Item.Get()) {
                return Current->GetName();
            }
            return {};
        }
    };
}
```

### Keep one object alive for a specific operation

Suppose a preview must retain its item even after the player removes it from
the inventory. Give the preview a strong reference and release it when the
preview closes. Destroying the preview also releases its reference.

```cpp
#include "UObject/Object.h"
#include "UObject/StrongObjectPtr.h"

namespace UAPKG_RUNTIME {
    struct FPreview {
        TStrongObjectPtr<UObject> Item;

        void Open(UObject* Selected) { Item.Reset(Selected); }
        void Close() { Item.Reset(); }
    };
}
```

Each copy of a strong pointer keeps its own reference. A callback that captures
one by value can keep the item alive after `Close()`. Use a weak pointer for
callbacks that should do nothing once the item is gone. Avoid keeping a strong
reference back to a `UObject` that owns the preview. That cycle can keep both
alive indefinitely.

### Keep a collection alive

If the shard itself owns the inventory, Unreal needs to know which items it
should retain. This example belongs in a runtime shard's implementation.
The same pattern works in embedded code.

```cpp
#include "UObject/GCObject.h"
#include "UObject/UObjectGlobals.h"

namespace UAPKG_RUNTIME {
    struct FInventory final : FGCObject {
        TArray<TObjectPtr<UObject>> Items;

        void AddReferencedObjects(FReferenceCollector& Collector) override {
            Collector.AddReferencedObjects(Items);
        }

        FString GetReferencerName() const override {
            return TEXT("FInventory");
        }
    };
}
```

Removing an item releases the inventory's reference. Unreal can collect it
once no other strong references keep it reachable. Give each `FGCObject` a
stable address. If you keep several inventories in a resizable array, use
`TArray<TUniquePtr<FInventory>>` so resizing cannot move the registered objects.

### Clean up per-world state in Play In Editor

Several Play In Editor (PIE) worlds can share one runtime. Static state in
an embedded shard can also outlive a world when its owning module stays loaded.
A static `TStrongObjectPtr<UWorld>` can keep an old world alive after play stops.
A single weak world pointer still lets one PIE client overwrite another's state.

- Prefer one state object per world. A [`UWorldSubsystem`](https://dev.epicgames.com/documentation/en-us/unreal-engine/API/Runtime/Engine/UWorldSubsystem?application_version=5.7)
  in the game or plugin can own that state and pass it to the shard.
- If the runtime needs a shared registry, key entries by `TObjectKey<UWorld>`.
  Have the host remove the departing world's entry during teardown, for example
  in the subsystem's `Deinitialize()`. Release strong references, unregister
  callbacks and discard pending work for that world. Leave other worlds intact.
- Test with two PIE clients in one process. Give each a different selection,
  stop play and start again. Each client should see only its own selection
  during play and start the next session with an empty cache.

See Epic's [object pointer guide](https://dev.epicgames.com/documentation/en-us/unreal-engine/object-pointers-in-unreal-engine?application_version=5.7)
for pointer costs, reference cycles and thread safety.

## Read package names and versions

uapkg reads the manifest from the source being built. A temporary `link:`
exposes the checkout's own version while the lockfile retains the upstream pin.
For example, a checkout at `2.3.4-beta.1+local` provides the following values
while compiling its embedded or runtime code.

| Macro                       | Example value          |
| --------------------------- | ---------------------- |
| `UAPKG_SHARD_NAME`          | `"@team/pricing"`      |
| `UAPKG_SHARD_VERSION`       | `"2.3.4-beta.1+local"` |
| `UAPKG_SHARD_VERSION_MAJOR` | `2`                    |
| `UAPKG_SHARD_VERSION_MINOR` | `3`                    |
| `UAPKG_SHARD_VERSION_PATCH` | `4`                    |

The generated wrapper saves and restores each macro around the shard's own
header or implementation. Use C++ constants to inspect a dependency. For
example, Pricing can check the version of Common selected for its own edge.

```cpp
namespace UAPKG_EMBEDDED {
    static_assert(deps::pkg::common::version::major >= 2);
    inline constexpr auto& LibraryName = deps::pkg::common::package::name;
}
```

In a consuming Unreal module, include `"uapkg/common.h"` and use
`uapkg::pkg::common::package::name` and `uapkg::pkg::common::package::version`.
The generated `version` namespace exposes `major`, `minor`, `patch` and
`string`, which is the same full version as `package::version`. The strings
are narrow character arrays. Metadata stays at package level for both shard types. With an alias such as `core`, the version check
becomes `deps::core::version::major`.

The namespaces `deps`, `package` and `version` inside a shard are reserved for
generated bindings. The same words are valid package names under `pkg` or `org`.

## Share state across modules

Suppose two incompatible versions of a testing framework need one test registry.
Keep the framework code in each version's ordinary `include/` and `src/`. Declare
`"dependencies": { "common": "^1.0.0" }` and add "common" to `build.privateShards` in both framework versions. When both resolve
to the same release from the same registry, they share the test registry object.
Another framework requiring Common v2 gets separate storage. To develop with
sibling checkouts, use `"dependencies": { "common": "local:../Common" }`.

For a runtime version of Common, create these three files in `Common/`.
Every consumer of the same resolved instance reaches the same storage.

**`uapkg.json`**

```json
{
  "kind": "shard",
  "shardType": "runtime",
  "name": "common",
  "version": "1.0.0",
  "build": {
    "publicDependencyModuleNames": ["Core"]
  }
}
```

**`include/shard.h`**

```cpp
#pragma once
#include "CoreMinimal.h"

namespace UAPKG_RUNTIME {
    struct FRegistry {
        TArray<FString> Names;
        int32 Passed = 0;
    };
    UAPKG_EXPORT FRegistry& GetRegistry();
}
```

**`src/Registry.cpp`**

```cpp
#include "../include/shard.h"

namespace UAPKG_RUNTIME {
    FRegistry& GetRegistry() {
        static FRegistry Registry;
        return Registry;
    }
}
```

Inside either framework's `UAPKG_EMBEDDED` namespace, call `deps::pkg::common::GetRegistry()`.
A game or plugin module that declares `common` directly can call
`Uapkg.AddShard(this, "common", ConditionalAddModuleDirectory)` and use the same object.

```cpp
#include "uapkg/common.h"

void RecordPass() {
    ++uapkg::pkg::common::GetRegistry().Passed;
}
```

If a library needs both behaviors, give the embedded API and its runtime
separate manifests. The embedded package declares the runtime in `dependencies`.
This lets API versions change independently of the version that owns the state.
Callers share state only if they resolve to the same runtime instance.

Keep the storage in a runtime `.cpp` file. A header guard only guards one translation
unit, and an inline static can have separate copies in different DLLs.

| Macro            | Where to use it                              |
| ---------------- | -------------------------------------------- |
| `UAPKG_EMBEDDED` | Embedded headers and implementations         |
| `UAPKG_RUNTIME`  | Runtime headers and implementations          |
| `UAPKG_EXPORT`   | Runtime symbols that cross module boundaries |

### Embed a shard in a runtime

Either type can depend on either type. Declare direct dependencies in `dependencies`.
For example, a registry runtime can use an embedded counter to assign keys.

```json
{
  "kind": "shard",
  "shardType": "runtime",
  "name": "registry",
  "version": "1.0.0",
  "dependencies": { "counter": "^3.0.0" },
  "build": { "privateShards": ["counter"] }
}
```

In `src/Registry.cpp`, call the helper through its dependency alias.

```cpp
#include "../include/shard.h"

namespace UAPKG_RUNTIME {
    int NextKey() {
        return deps::pkg::counter::NextCounter();
    }
}
```

Declare `UAPKG_EXPORT int NextKey();` in the runtime's `include/shard.h`.
The installer generates the module and its build rules. Only the host that
directly declares Registry calls `Uapkg.AddShard(this, "registry", ConditionalAddModuleDirectory)`.

- If Inventory and Crafting use the same Registry instance, both see its one counter.
- If Registry reaches the same Counter v3 instance by two paths, that module compiles it once.
- Another runtime or the game embedding v3 directly gets its own counter.
- If Counter depends on another runtime, Registry links that runtime. Its callers need no extra declarations.
- The [visibility rules](#declare-shard-visibility) determine which runtime dependencies propagate to callers. Cycles are rejected.

### Declare engine modules and runtime dependencies

Use `build.publicDependencyModuleNames` for Unreal libraries used by the
public runtime header. Use `build.privateDependencyModuleNames` for implementation
details. For example, another runtime shard can expose `FJsonObject`, use
`IPluginManager` internally and depend on the registry above.

```json
{
  "kind": "shard",
  "shardType": "runtime",
  "name": "reporting",
  "version": "1.0.0",
  "dependencies": { "common": "local:../Common" },
  "build": {
    "privateShards": ["common"],
    "publicDependencyModuleNames": ["Json"],
    "privateDependencyModuleNames": ["Projects"]
  }
}
```

In `reporting/src/Report.cpp`, use the dependency alias inside the
generated runtime namespace.

```cpp
#include "../include/shard.h"

namespace UAPKG_RUNTIME {
    int32 PassedCount() {
        static_assert(deps::pkg::common::version::major == 1);
        return deps::pkg::common::GetRegistry().Passed;
    }
}
```

- The helper links `Json` into direct consumers of Reporting. `Projects` stays
  private to Reporting. The project does not need to repeat these declarations.
- Omitting `build` has the same effect as `"build": {}`. Every runtime gets
  `Core` publicly by default. You can explicitly list it as private instead.
- uapkg adds `CoreUObject` privately when it detects [experimental private reflection](experimental/runtime-shard-reflection.md#declare-private-reflected-types),
  unless you already declared it. Public reflection makes `CoreUObject` public.
  Including engine headers alone does not trigger detection.
- Declare `Engine` and any other modules your code uses explicitly. For example,
  add `"privateDependencyModuleNames": ["Engine"]` under `build` if only the
  implementation needs `UTextureRenderTarget2D`.

### Select dependencies for an Unreal target

Use `build.conditions` when the same checkout builds for different targets.
For example, this library can use the Property Editor only in Editor builds,
and request ImageWrapper dynamically on Win64.

```json
{
  "build": {
    "publicDependencyModuleNames": ["Core"],
    "privateDefinitions": ["REPORTING_ENABLE_STATS=1"],
    "conditions": [
      {
        "target": "Editor",
        "privateDependencyModuleNames": ["PropertyEditor"],
        "privateDefinitions": ["REPORTING_WITH_DETAILS=1"]
      },
      {
        "platform": "Win64",
        "dynamicallyLoadedModuleNames": ["ImageWrapper"]
      },
      {
        "withDevAutomationTests": true,
        "privateDependencyModuleNames": ["Json"],
        "privateDefinitions": ["REPORTING_TEST_JSON=1"]
      }
    ]
  }
}
```

UnrealBuildTool evaluates these rules for each target. All filters in a rule
must match. Every matching rule adds its settings to the unconditional lists.
Reinstall after editing the manifest. Switching targets alone requires no reinstall.

| Filter                   | Values or meaning                                                       |
| ------------------------ | ----------------------------------------------------------------------- |
| `target`                 | `Game`, `Editor`, `Client`, `Server` or `Program`                       |
| `platform`               | An Unreal platform name such as `Win64`, matched without regard to case |
| `configuration`          | `Debug`, `DebugGame`, `Development`, `Test` or `Shipping`               |
| `withEditor`             | Whether the target compiles against the editor                          |
| `withDevAutomationTests` | Whether development automation tests are enabled                        |

The last condition follows Unreal's `WITH_DEV_AUTOMATION_TESTS` build flag.
In UE 5.7.3 this normally includes Debug, DebugGame and Development and excludes
Test and Shipping. Target rules can override those defaults. Use `false` to
select the inverse. The condition does not run tests or exclude source files.
Guard code that uses the test-only Unreal dependency in the runtime implementation.
See [conditional imports](#conditional-imports).

```cpp
#if defined(REPORTING_TEST_JSON)
#include "Dom/JsonObject.h"
#endif
```

Each rule needs at least one filter and at least one module, shard or definition (or a reflection header with the experiment enabled).
Runtime shards support all four settings under `build` and on individual rules.

- `publicDependencyModuleNames` makes matching libraries available to the runtime and its direct consumers. Keep conditional declarations in public
  headers behind guards visible to both sides.
- `privateDependencyModuleNames` links libraries into the runtime implementation.
- `dynamicallyLoadedModuleNames` declares runtime dependencies. Your C++ code
  controls loading through Unreal's module manager. A module cannot be both
  dynamically loaded and statically linked for the same target.
- `privateDefinitions` sets macros only for compilation of the generated runtime
  module. For example, use `#if defined(REPORTING_WITH_DETAILS)` around the matching
  implementation. Use `NAME` or `NAME=value` with an integer or identifier.
  Embedded code compiled into this module sees these definitions. Other modules
  do not inherit them. Keep them out of exported layouts, signatures
  and inline implementations.

Use distinct names for flags and declare each module or definition only once
per target. Mutually exclusive rules can give a flag different values.
`publicDefinitions` is rejected because two runtime versions can reach the
same consumer. Put project-wide flags in the owning Unreal module instead.

### Declare shard visibility

When authoring an embedded or runtime shard, list every direct dependency in
`dependencies` with its source and in `build` with its visibility. The CLI maintains
both entries. A new dependency defaults to `privateShards`. Use `--public` to
expose one in a header. Project and plugin authors keep using `Uapkg.AddShard`
or `Uapkg.AddShards` in their module rules.

```shell
uapkg add @acme/inventory --public
uapkg add logging
```

For Shop, the resulting manifest could look like this.

```json
{
  "kind": "shard",
  "shardType": "runtime",
  "name": "shop",
  "version": "1.0.0",
  "dependencies": { "@acme/inventory": "^2.0.0", "logging": "^1.0.0" },
  "build": {
    "publicShards": ["@acme/inventory"],
    "privateShards": ["logging"]
  }
}
```

Use package names in both lists, even when a dependency has a C++ alias.
Updating a version preserves visibility. Explicitly passing `--public` promotes existing private declarations and retains their target filters. `uapkg remove logging`
removes its source and all matching visibility entries, including conditional
ones. It keeps any other settings in those conditions.

Shop can return a plain C++ pointer in `include/shard.h`.

```cpp
#pragma once
#include "uapkg/deps/@acme/inventory/shard.h"

namespace UAPKG_RUNTIME
{
    using FInventory = deps::org::acme::inventory::FInventory;
    UAPKG_EXPORT FInventory* GetInventory();
}
```

A game that adds only Shop can call
`uapkg::pkg::shop::GetInventory()->AddItem(1)` on a valid instance. The
generated rules link Inventory and its public dependencies transitively. They
stop at private dependencies such as Logging, even when Logging exports its
own functions. Each resolved runtime instance links once per consumer.
Callers get a top-level `uapkg::` alias only for shards they add directly.

Use `publicShards` for dependencies referenced in `include/`, including
inline implementations. Use `privateShards` for dependencies needed only
by `src/`. Both lists work for embedded shards, which compile inside the
consuming module. A runtime can embed another shard only privately because
its embedded state belongs to that runtime module. To expose the functionality,
export a runtime function that calls the embedded implementation.

### Conditional imports

Move a dependency from the unconditional list into `build.conditions` to
select it per target. For example, Shop exposes Inventory in Editor and
uses it internally elsewhere. Its Inspector dependency exists only in Editor.

```json
{
  "dependencies": { "@acme/inventory": "^2.0.0", "inspector": "^1.0.0" },
  "build": {
    "conditions": [
      {
        "withEditor": true,
        "publicShards": ["@acme/inventory", "inspector"]
      },
      {
        "withEditor": false,
        "privateShards": ["@acme/inventory"]
      }
    ]
  }
}
```

Use any of the five [target filters](#declare-engine-modules-and-runtime-dependencies).
Each dependency can appear only once per matching target. A dependency with
no matching rule stays resolved in the lockfile and out of that target's
build through this parent. Run `uapkg install` after manifest changes.
Switch targets without reinstalling.

In `include/shard.h`, guard the literal include and the public declarations
that need it. In `src/` the Inventory dependency is available on both targets.

```cpp
#if WITH_EDITOR
#include "uapkg/deps/@acme/inventory/shard.h"
#include "uapkg/deps/inspector/shard.h"

namespace UAPKG_RUNTIME
{
    UAPKG_EXPORT void Inspect(deps::org::acme::inventory::FInventory* Inventory);
}
#endif
```

UnrealBuildTool selects the build rules. The C++ preprocessor evaluates
the guards around literal includes. Keep them aligned. Macro-generated
uapkg include paths are unsupported. The CLI diagnoses simple same-file
literal macros where it can recognize them.

### Build and maintain runtime shards

Run `uapkg install` from the host project after changing dependencies or
module settings. The installer generates
`Source/UapkgShardRuntime/UapkgRt_<id>/` for each resolved runtime. The helper
adds the appropriate private dependencies when a module calls `Uapkg.AddShard`.
Unreal skips runtimes reachable only through disabled plugins. The installer
leaves your descriptors, targets and authored module rules untouched.
For normal installs, ignore `/Source/UapkgShardRuntime/` in Git. When
[vendoring](vendoring.md), commit the generated runtime directory and its hidden
marker. Always ignore `/Source/UapkgIndex`.
The installer refreshes and removes its own unchanged generated files. Keep edits
in the local checkout.

For a local shard, workspace member or development link, the Unreal module name
comes from the checkout's canonical project-relative path, package name and
version. Changing build settings can require recompilation while keeping
the same module name. Run `uapkg install` after editing the manifest before
using `--frozen` again.
Registry and Git runtimes keep their resolved package identities.

Moving a checkout relative to the project, changing versions or switching
sources can give a runtime a new name. Unreal can retain the previous DLL or
its Editor module entry. If you see a stale entry, clean and rebuild the Editor
target. uapkg leaves Unreal's `Binaries/` and `Intermediate/` directories alone.

- All callers of one resolved runtime share its storage in a process, including
  multiple PIE worlds. Reset per-test data and [clean up per-world state](#clean-up-per-world-state-in-play-in-editor)
  explicitly. Synchronize concurrent mutations. Separate processes have separate storage.
- Different runtime versions or separate local checkouts get distinct namespaces
  and storage, even when two checkouts have identical package names and versions.
  Embedded shard state remains isolated by module and resolved instance.
- Use relative includes and export cross-module functions with `UAPKG_EXPORT`.
  Avoid static initialization with side effects.
- The build map stores direct dependencies. Multiple paths to the same runtime
  produce one generated module. Each active runtime adds Editor compilation,
  linking and debug symbol costs. A monolithic Game links them into its executable.

### Distribute a runtime shard

Keep `"kind": "shard"` on the registry record. Both types use the same registry
namespace. The installed package manifest supplies `shardType` and `build`.
Run `uapkg pack` in the shard directory. Include `include/shard.h`, its supporting
headers and the `.cpp` files under `src/`. The host validates the layout after
applying patches and generates one Unreal module per resolved runtime.

Consumers use the same `add`, `update`, `remove` and `install` commands as for
embedded shards. For example, `uapkg add common` installs a published shard.
Git references, workspace members and catalogs work the same way. An install
in a standalone plugin or shard can fetch and pin its dependencies. Run
`uapkg install` in the host project to generate the build bindings.

A temporary `link:` uses the checkout's type
and module declarations while retaining the upstream pins. Remove links before
using `--frozen` or vendoring.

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

Suppose `uapkg.lock` pins Common at 2.2.0 and the registry has 2.3.1.
After you add the override above, `uapkg install --frozen` leaves the pin
intact and reports `LOCKFILE_OUT_OF_SYNC`. In JSON output, the diagnostic's
`data.issues` array includes a `LOCKFILE_VERSION_MISMATCH` with the locked
version, requested range and dependency path through Pricing. Switching
registries can produce `LOCKFILE_SOURCE_MISMATCH`.

If the override is intentional, run `uapkg install` and review `uapkg.lock`
before retrying the frozen install. If the release is missing or its
integrity has changed, investigate the registry error first.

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
instance. Patches belong to the project in `patchedDependencies`. Patch capture
includes new files under `include/` and `src/` by default. If saving or removing
a patch changes the list of C++ sources or entry headers, run `uapkg sync`
to regenerate the wrappers. In a [vendored project](vendoring.md#update-the-snapshot),
the patch command refreshes the bindings and inventory automatically.

## Runtime lifecycle

**Each resolved runtime shard initializes once when first required and stays
loaded until normal application shutdown.** Unreal's module manager owns the
module. This applies to ordinary C++ runtimes too. You only need
`src/lifecycle.cpp` for [custom callbacks](#optional-module-callbacks) and
[operation guards](#guard-a-runtime-operation).

All paths to the same resolved instance share one module. For example, Inventory
might use Ledger v1 directly while Crafting reaches it through Pricing and Tax.
[Unloading Inventory](#unloading-a-consumer-plugin) leaves Crafting's path to
Ledger intact. Ledger v2 has a separate module and state. A runtime used only
by a plugin that never loads can stay dormant.

### Choose an owner for runtime state

Start with an ordinary C++ object when a resource belongs to a caller.
For example, the `inventory` runtime can expose a session in `include/shard.h`.

```cpp
namespace UAPKG_RUNTIME
{
    class FSession
    {
    public:
        int AddItem() { return ++ItemCount; }

    private:
        int ItemCount = 0;
    };
}
```

Each consuming module can hold a session as a member.

```cpp
#include "Modules/ModuleInterface.h"
#include "uapkg/inventory.h"

class FShopModule final : public IModuleInterface
{
    uapkg::pkg::inventory::FSession Inventory;
};
```

Two modules using the same resolved runtime share the code and the C++ type.
Each session starts at zero. Pass a session by reference when another caller
should work with the same data, and keep the owner alive until that work ends.
Different resolved versions have distinct C++ types. Convert at the boundary
when you need to exchange data between them.

Use constructors and destructors (RAII) to pair acquisition with release.
Choose an owner whose lifetime matches the resource, such as a player, world
or module. For example, a database connection can close when its session
ends. If release requires an engine service, close it while that service is
still available. A module member's destructor may run too late.

Reserve runtime statics for deliberately shared data. Every caller of the
same resolution sees that state, including multiple PIE worlds in one process.
Neither a session nor a pure function needs lifecycle callbacks.

### Unloading a consumer plugin

Even after the last consumer unloads, Ledger keeps its counter and caches.
When Inventory reloads, its new session sees the existing counter. The runtime
does not restart. Keep per-plugin state in a session if it should reset on
reload. Clearing a shared cache during plugin cleanup affects every caller.

If your plugin supports dynamic unloading, finish its cleanup before Unreal
unloads its code. Use the plugin's `ShutdownModule()` or an earlier point
while the services you need are still available.

1. Stop accepting new work. Unregister the plugin's delegates, timers and
   callbacks, including any registered with the shared runtime.
2. Cancel or finish queued work, wait for in-flight callbacks to return and
   join the plugin's workers. Nothing should still be executing plugin code
   or scheduled to call it later.
3. Clear any references the runtime or other consumers hold to plugin-owned
   objects. Then release the plugin's sessions and other resources. Leave
   shared resources available to the remaining consumers.

**A cancelled callback can outlive the plugin.** For example, Unreal can
destroy a ticker delegate on a later tick even after `FTSTicker::RemoveTicker`
returns. Its destructor or a captured object's deleter may need code in the
plugin DLL. Arrange for that storage to be destroyed while the DLL is still
loaded, or let a longer-lived module own the delegate and its captures.
Disconnect access to the plugin before unloading it. If you cannot guarantee
safe destruction, keep the plugin code loaded.

Runtime guards cannot keep a consumer DLL loaded. At application exit,
engine services may already be stopping when `ShutdownModule()` runs.
Remove registrations that depend on those services earlier. On reload,
register again once the required services are ready.

In a monolithic build, Unreal can restart the consumer module while its code
stays in the executable. Keep state that should reset on reload in module
members or sessions. Static variables can survive the reload.

### Optional module callbacks

For resources shared by the whole runtime, such as a worker, delegate or
cache, define any of these zero-argument functions in `src/lifecycle.cpp`.
Use that exact lowercase path and the runtime namespace. Leave out callbacks
you do not need. Run `uapkg sync` after adding or removing the file.

```cpp
namespace UAPKG_RUNTIME
{
    void Startup()             { /* Open a process-level cache. */ }
    void EngineReady()         { /* Register engine delegates. */ }
    void EngineStopRequested() { /* Signal workers that use engine services. */ }
    void EngineStopping()      { /* Unregister delegates and release engine resources. */ }
    void ShutdownRequested()   { /* Wake the cache worker and ask it to stop. */ }
    void Shutdown()            { /* Join the worker, then flush and close the cache. */ }
}
```

Two versions have independent callbacks. Two paths to the same instance share
one set of callbacks. Embedded shards have no callbacks, but their active
dependencies participate in the order. These C++ functions run in Unreal on
the game thread. Installation and packing never execute them.

| Callback              | What callers can rely on                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Startup`             | Selected runtime dependencies have started. The engine and a playable world may still be absent.                                                    |
| `EngineReady`         | Unreal has reached `OnPostEngineInit`. Dependencies have completed their engine callbacks. A runtime loaded later catches up when its module loads. |
| `EngineStopRequested` | At `OnEnginePreExit`, all runtimes stop accepting new guarded engine work. Signal cancellation and return promptly.                                 |
| `EngineStopping`      | After all engine stop requests, each runtime waits for its own guarded engine work and releases engine resources in reverse startup order.          |
| `ShutdownRequested`   | During Unreal's `PreUnloadCallback()` pass, new guarded runtime calls are closed. Wake runtime workers and return promptly.                         |
| `Shutdown`            | Unreal runs `ShutdownModule()` in reverse startup order. Each runtime waits for its own guarded calls before final cleanup.                         |

**Signal first, clean up later.** If a parent worker is blocked inside a
dependency, the dependency may need to wake it. Waiting in the parent's
request callback would prevent Unreal from reaching the dependency's request.
Keep both request callbacks short. Do not join workers, wait for another
module's cleanup or free resources that could still be in use there.

Unreal owns module shutdown. The dependency graph determines which runtimes
start, but it cannot extend another module's lifetime. This applies to regular
plugins and dynamically loaded services too. A service loaded after your
runtime may shut down first. It can also stop accepting calls during its own
pre-unload callback. Release registrations while the provider is usable, for
example in the owning session or in `EngineStopping`. Avoid calling a cached
module interface during final cleanup. A loaded module can already be
stopping, and guarded calls into dependencies can return their fallback.

Without engine initialization, such as in some tools, only `Startup`,
`ShutdownRequested` and `Shutdown` may run. No callback is guaranteed after a crash. Avoid loading additional
modules during teardown. These guarantees exclude Live Coding and dynamic
unloading of the generated runtime module itself. Declare any engine modules
your code uses under `build` as usual.

### Automatic and explicit startup

Keep using `Uapkg.AddShard` or `Uapkg.AddShards` in the consuming module.
UnrealBuildTool collects the actual selections for the target, follows the
active public and private edges and generates a plan under `Intermediate`.
The bootstrap schedules dependencies ahead of the consumer's loading phase.
Some early loading-screen phases are optional, so their dependencies can
start together after configuration loads. Disabled plugins and unselected
shards do not trigger startup.

After the bootstrap registers, a game-thread load also prepares dependencies
just before the consumer enters `StartupModule()`. This covers phase `None`
modules, plugins mounted explicitly and consumers loaded ahead of their
usual phase. You can load these modules normally. Dependencies used only by
a dormant module stay dormant. A runtime shared with another module starts
when the first consumer needs it.

**If your module can run before the bootstrap**, call the helper first in
`StartupModule()`. In particular, use it for `EarliestPossible` consumers.
Unreal can start project modules before plugins in that phase.

```cpp
#include "uapkg/lifecycle.h"

void FInventoryModule::StartupModule()
{
    uapkg::StartRuntimes();
}
```

The helper is safe to call more than once. Unreal handles shutdown. If you
also consume a package named `lifecycle`, include `uapkg/lifecycle.hpp` for the
helper and `uapkg/lifecycle.h` for the package.

When the bootstrap detects a consumer that finished startup with missing
runtimes, its warning lists the module, loading phase and package versions.
The warning can arrive after the first failing call. A later load can also
leave a dependency shutting down before its consumer. Use the helper even if
another enabled plugin happens to initialize the same dependency first.

### Constructors and nested loads

Keep runtime-dependent work out of static initializers and class default
object constructors. Unreal may create a class default object while the
loader is processing registrations, or even before a manual load is requested.
Calling the helper in `StartupModule()` cannot protect those earlier calls.
Set plain defaults in the constructor and access the runtime from module
startup or a later method. Wait for `EngineReady` when using engine services.

A startup callback can load an independent module on the game thread. Avoid
loading a consumer that depends on the runtime currently starting. Defer that
load until the callback returns to prevent a circular initialization.

### Check readiness before using engine services

An early caller can bring forward a shared runtime and its dependencies.
Other consumers keep their own phases. For example, adding an early plugin
can cause a store that previously started after engine initialization to
start before `GEngine` exists. Keep engine-dependent work in `EngineReady`.

Runtimes with `src/lifecycle.cpp` expose four queries. `lifecycle::IsStarted()`
becomes true after `Startup` returns and clears when runtime shutdown begins.
`lifecycle::IsEngineReady()` becomes true after `EngineReady` returns and
clears when engine stopping begins. `lifecycle::IsEngineStopping()` is true
from engine stopping through final shutdown. `lifecycle::IsShutdownRequested()`
is true once runtime shutdown starts. Inside another shard, use the same functions through
`deps::pkg::store::lifecycle`.

```cpp
#include "uapkg/store.h"

bool CanUseStoreServices()
{
    return uapkg::pkg::store::lifecycle::IsEngineReady();
}
```

These queries are snapshots. The state can change immediately after a query.
A playable world has its own lifetime. Inspect existing worlds as needed
and use world initialization and cleanup delegates to track later changes,
including multiple Play In Editor sessions.

### Guard a runtime operation

For a runtime with `src/lifecycle.cpp`, put a guard at the top of a function
that needs a resource owned by that runtime. Use the guard in the shard's
own C++ source or inline API. Callers keep using the same function.

```cpp
namespace UAPKG_RUNTIME
{
    void FlushCache()
    {
        UAPKG_REQUIRE_STARTED();
        Cache.Flush();
    }

    int GetItemCount()
    {
        UAPKG_REQUIRE_ENGINE_READY(-1);
        return Inventory->GetItemCount();
    }
}
```

An unavailable operation returns immediately. Use empty parentheses for
`void` or supply a fallback value appropriate for the return type. Choose
a value callers can distinguish from a successful result. Pure functions
that work at any phase need no guard.

| Runtime phase                                                     | `UAPKG_REQUIRE_STARTED` | `UAPKG_REQUIRE_ENGINE_READY` |
| ----------------------------------------------------------------- | ----------------------- | ---------------------------- |
| Before or during `Startup`                                        | Return fallback         | Return fallback              |
| After `Startup`, including inside `EngineReady`                   | Run                     | Return fallback              |
| After `EngineReady` returns                                       | Run                     | Run                          |
| From the start of engine stopping until runtime shutdown          | Run                     | Return fallback              |
| From the start of runtime shutdown, including `ShutdownRequested` | Return fallback         | Return fallback              |

The guard counts the operation until it leaves the enclosing C++ scope,
including early returns. Keep it in the same block as the protected work.
Each resolved version has independent counts. The runtime stops admitting
engine operations and waits for existing ones to finish **before** calling
`EngineStopping`. Runtime-only work drains before `Shutdown`. A guard does
not serialize concurrent calls or make an Unreal API safe on worker threads.

If the function queues a task, its guard ends when the function returns.
Guard the task body separately. Stop producers and arrange cancellation
before teardown. A worker that waits for its own cleanup callback creates
a deadlock. For a blocking queue, signal its wake event in the matching
request callback. For a long CPU loop, checking the stop query between
batches is another option. Short operations can simply finish.

The game thread can process queued completions while waiting
when Unreal's task graph permits it. A stalled drain warns after one second
and repeats every five seconds in logging builds. It keeps waiting to avoid
destroying a resource still in use. **A worker that never returns can block
the entire game on exit**, including in Shipping. Avoid holding locks needed by workers.
The guards do not keep DLLs loaded or protect calls through stale pointers.

### Diagnose early calls

When logging is available, a skipped call reports the package, version,
function, line, required phase and current phase. The generated Core-only
`UapkgGuard` module buffers early warnings until the bootstrap can log them.
Duplicate warnings can be grouped and a full buffer reports dropped warnings.
Guard decisions and cleanup waits also apply in Shipping with logging disabled.

On targets with CoreUObject and logging, the bootstrap can identify a
class default object (CDO), its nested subobjects and the current constructor
depth. Runtime shards need no extra Unreal dependency for this diagnostic.
The current object and its outer chain cannot identify every enclosing
constructor. Before the provider registers, constructor context may be
unavailable. The guard checks the runtime phase even in a CDO. It cannot
identify all C++ static initializers.

Never cache a fallback in a function-local static. A first call made too
early can keep that fallback for the rest of the process. Check readiness
before the declaration, or initialize the value in the appropriate callback.

```cpp
int GetInitialItemCount()
{
    UAPKG_REQUIRE_ENGINE_READY(-1);
    static const int InitialCount = Inventory->GetItemCount();
    return InitialCount;
}
```

## Install, update and distribute

Run `uapkg install` in the host project before generating project files or building.
The CLI generates `Plugins/uapkg/UapkgShardRules/`. Projects with runtime
shards use its bootstrap module to load the selected runtimes through
`FModuleManager` in dependency order. Embedded-only projects use the build
rules without a bootstrap. Only projects with runtime callbacks need the
generated `UapkgGuard` module.
Its helper reads project-specific bindings and
compiled source wrappers in `.uapkg/state/shards/` by default.
[Vendored projects](vendoring.md) commit these files under `.uapkg/bindings/shards/`
and build directly from a checkout. A consuming plugin requires a host
with these generated rules available when Unreal compiles its build files.

Run `uapkg list --json` for the locked graph and `uapkg why common` to trace how
the project depends on `common`. The report shows up to 50 paths, alternating
between matching instances. When there are more paths it also shows the exact
total. The registry name and abbreviated shard ID distinguish copies of the
same version from different registries.

In `uapkg why common --json`, `data.totalPaths` is a decimal string so large
counts remain exact. `data.truncated` tells you whether the report omitted
paths. Each step in `data.paths[].path` includes a `kind`, `source` and full
`id`. Use that ID to look up the plugin in `packages` or the shard in `shards`
in the lockfile. Registry steps also include the `registry` name.
Use `uapkg update pricing --recursive` to refresh a dependency and its children,
or `uapkg remove pricing` to remove the direct requirement.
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
shard by name. A custom `path` sets the entire shard installation directory.
For shards, `local:`, `link:` and `workspace:` use their checkouts directly.
Local Unreal plugins that consume shards may have a separate
[project-owned plugin directory](plugin-mounts.md) for each game's build outputs.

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

## Recover an interrupted shard install

Keep `.uapkg/state/` intact. Run `uapkg install` to recover an interrupted
installation, or rerun `uapkg sync` for an interrupted offline refresh.
Sync asks you to finish a pending installation first. A dry run reports
unfinished work and leaves the project unchanged.

uapkg prepares the bindings, runtime modules and rules plugin together under
`.uapkg/state/transactions/`. Keep generated outputs on the same volume as
this directory. uapkg keeps the previous generated files until the
project manifest and lockfile changes commit. Recovery restores the previous
generation before the commit point and finishes cleanup after it. Unreal's
`Binaries` and `Intermediate` directories stay in place in a built rules plugin.

If recovery reports a changed file, save your edits outside the generated
directories. Move a conflicting live file aside before retrying. For a
changed backup, restore the original contents in place. uapkg checks file
identity as well as contents. `--force` leaves conflicting edits intact.

Windows can report a valid file ID as a negative number. uapkg preserves
that value exactly. Leave the recorded ID intact. Even a byte-for-byte
copy of a backup can have a different ID.

The same commit decision covers managed plugins, mounts, links, shard sources,
generated outputs, receipts, the manifest and the lockfile. Verified plugin
archives can stay in the shared cache after rollback. IDE navigation updates
separately. Hooks and Unreal project integration run after commit. For
`VENDOR_FINALIZATION_PENDING`, follow the
[vendor recovery instructions](vendoring.md#finish-an-interrupted-inventory-update).

On Windows, uapkg supports long paths when creating temporary directories.
Use a shorter checkout path if Windows cannot start a process in the
project folder or a build tool rejects a path.

## Refresh C++ sources offline

| Change                                                            | Next step                    |
| ----------------------------------------------------------------- | ---------------------------- |
| Edit an implementation or an ordinary embedded shard header       | Build normally               |
| Change a reflection header or a runtime header under `include/`   | Run `uapkg sync` and rebuild |
| Add, rename, move or remove a `.cpp` under `src/`                 | Run `uapkg sync` and rebuild |
| Change dependencies, aliases or module settings                   | Run `uapkg install`          |
| Lose local installation state in a standard, non-vendored project | Run `uapkg install`          |

Run `uapkg sync` from the host project or a workspace member. It uses the
installed graph and regenerates wrappers, runtime modules and enabled IDE
navigation locally. It leaves the manifest and lockfile untouched and skips
registry requests, lifecycle hooks and host integrations. A vendored project
must pass its inventory checks first. Its checked-in snapshot lets you
sync without local installation receipts. Capture edits to managed sources
as patches. Commit updated vendored bindings with your source changes.

Use `uapkg sync --index` to refresh IDE navigation for one run even when
`install.shardIndexing` is disabled. This leaves the saved setting unchanged.
If an installation or manifest update still needs recovery, both sync commands
stop before refreshing any files. Keep `.uapkg/state/` intact, run
`uapkg install` to finish recovery, then retry the sync.

The same command [refreshes local plugin mounts](plugin-mounts.md#keeping-each-game-current)
even when the project has no shards. For example, run it after adding a
top-level plugin folder or replacing a copied SDK file. `uapkg sync --json`
reports the number of bound shards, runtimes and consumers, and includes
`data.mounts` when it refreshes one or more plugin mounts.

When UnrealBuildTool evaluates module rules, it compares the selected shard
source lists with the generated bindings. The diagnostic identifies the
package, consumer, added or removed files and the command to run. A cached
Unreal makefile can skip the rules and silently miss an addition. **Run
`uapkg sync` after a file list change even if the build reports that it is
up to date.** Generated wrappers also report a missing source during compilation.

### Live Coding on Windows

For an edit to an existing C++ function, save the file and request a Live
Coding build in the Editor (Ctrl+Alt+F11). If the change needs `uapkg sync`
in the table above, run it first. Sync refreshes generated files without
triggering compilation. For a new module or a change to the dependency
graph, close the Editor, install, rebuild and reopen the project.

Windows Live Coding can mistake two different DLLs for the same module
when their sizes and executable headers match. On supported modular Win64
Editor builds with Live Coding and MSVC, uapkg gives each resolved runtime
a distinct Windows image version. The generated module supplies it without
editing your target files. The shard's package version is unchanged.

Each number comes from the runtime's own identity. Parents, children and
traversal order do not enter the calculation. If two runtime IDs map to the
same number, uapkg assigns the next free number in sorted ID order across
the project's resolved runtimes. Adding or removing a competing ID can
change that assignment. Repeated syncs with unchanged inputs keep the same
numbers and leave identical generated files untouched.

The build rules preserve explicit linker versions, module definition files
and custom linker response files. They warn when these settings or an
unsupported toolchain prevent automatic protection. If the Editor reports
a DLL identity collision, Live Coding may report success while an edit is
missing. Close the Editor, rebuild and reopen the project. If the warning
persists, check the linker settings and use full builds for those runtimes.

## Inspect runtime sharing

```sh
uapkg list --shards
uapkg list --shards --depth 0
uapkg why common --runtime
uapkg why common --runtime --workspace inventory --json
uapkg why UapkgRt_0123456789abcdef
```

If an Unreal diagnostic mentions a generated module, copy its full `UapkgRt_…`
name into `uapkg why`. The report identifies the package, resolved version,
consumers, generated module directory and original runtime sources. Generated
wrappers also identify the package and source path in their first comment.

`list --shards` shows all locked shards and counts distinct generated runtime
modules. Use `--depth 0` for direct declarations. `why <name> --runtime` groups
the matching instances by resolved identity and shows the source, path, direct
parents and project or plugin consumers. Two pins linked to the same checkout
can share one generated module. A link can display a different active version.

Both commands work offline with `--json`, `--workspace <name>` and `--workspaces`.
They read the lockfile and the last generated binding map. A missing or stale map
can leave the mode `unknown`. Run `uapkg install` in the host project to refresh it.
The lockfile includes disabled plugins. Unreal decides which generated modules
are actually built for each target.

## Navigate shard source

Run `uapkg install` in the Unreal project, then open the `.uproject` in Rider.
Let Rider finish loading the Unreal model. Place the caret on a shard method in
a consuming module and use **Go to Declaration or Usages**. The shortcut depends
on your keymap. Try **F12** if **Ctrl+B** starts a build. Use **Ctrl+Space** for
completion. The existing `Uapkg.AddShard` call is enough.
You do not need an IDE extension or another edit to the module's build rules.

During project-file generation, UnrealBuildTool gives the editor a separate
view of each consuming module's C++ definitions, include paths and shard sources.
For example, Inventory and Crafting can both use Counter v2 with different
preprocessor definitions. Both views open the **same physical source**. Saving
through either path changes that source for every consumer, including other
projects that use the same local checkout.

Each runtime also gets its own IDE view with the authored implementation files
and public and private reflection headers. Follow a call into the implementation and then
navigate from a property use to its original declaration or between a reflected
method declaration and its definition. This works for local
and downloaded sources. The Solution sidebar may only list generated modules.
A breadcrumb like `.uapkg/state/i/<key>/s/src/reflection/Store.h` leads through
a link to the actual shard file. Editing that file edits the shard itself.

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

The default is `true`. With indexing disabled, run `uapkg sync --index` to
refresh navigation once. To re-enable it permanently, run
`uapkg config set install.shardIndexing true` and reinstall. On a vendored
checkout, `uapkg vendor verify --index` refreshes only local navigation.
The rules plugin consults `.uapkg/state/shard-index/views.json`
during IDE project generation and falls back to native bindings if the map is
missing or stale. Turning indexing off or removing the last shard cleans up owned index
entries. The source directories remain under the usual package ownership rules.
If the project already owns `Source/UapkgIndex`, a link has been replaced, or
links are unavailable, uapkg warns with `SHARD_INDEX_UNAVAILABLE` and keeps
native bindings available. Move a conflicting entry aside only after checking
its contents and run `uapkg install` to retry.

Run `uapkg sync` after adding or removing implementation files. Run `uapkg install`
after changing the modules in an Unreal descriptor. If Rider shows stale source after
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

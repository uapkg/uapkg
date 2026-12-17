# Shards for Unreal Engine

A shard is a C++ source package. Every shard declares `"kind": "shard"` and one
`shardType` in `uapkg.json`. Choose the type based on who should own its state.

| `shardType` | Compilation and state                                                                     | Author namespace |
| ----------- | ----------------------------------------------------------------------------------------- | ---------------- |
| `embedded`  | One copy of each resolved instance per consuming Unreal module                            | `UAPKG_EMBEDDED` |
| `runtime`   | One generated Unreal module per resolved instance, shared across its callers in a process | `UAPKG_RUNTIME`  |

Both types use `include/shard.h` and optional supporting headers. Put translation units
under `src/`, including subdirectories. An embedded shard can be header-only.
A runtime shard needs at least one `.cpp` file and can declare
[private reflected types](#declare-private-reflected-types). Use a plugin for
public reflected APIs, assets, custom module rules, descriptors or automatic lifecycle hooks.
If a shard stores engine objects, see [UObject references and garbage collection](#uobject-references-and-garbage-collection).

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
with `"counter": "catalog:legacy"` in its `shards` map. The same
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
  "shards": {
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

Use the same call syntax for both types. In a runtime, dependency aliases are available only to implementation files.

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
  "shards": { "common": "^2.0.0" }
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
Embedding the class in a reflected component does not make its fields visible
to the garbage collector.

| Use case                                       | How to hold the reference                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Use an object during a synchronous call        | Borrow a `UObject*` while the caller guarantees its lifetime.                                   |
| Cache an object owned elsewhere                | Store a `TWeakObjectPtr<T>` and check `Get()` before use.                                       |
| A game or plugin object owns the item          | Mark the reachable owner's `TObjectPtr<T>` with `UPROPERTY()` and pass the object to the shard. |
| A plain C++ owner must keep an object alive    | Use `TStrongObjectPtr<T>` and release it with `Reset()` or by destroying the pointer.           |
| A plain C++ owner must keep a collection alive | Use `FGCObject` to report the references to Unreal.                                             |

The examples below use `CoreUObject`. Declare it in
[`build.privateDependencyModuleNames`](#request-unreal-modules-for-embedded-code)
for embedded code or a runtime implementation. If the runtime exposes these
types in its public header, use [`build.publicDependencyModuleNames`](#declare-engine-modules-and-runtime-dependencies).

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
`"shards": { "common": "^1.0.0" }` in both framework versions. When both resolve
to the same release from the same registry, they share the test registry object.
Another framework requiring Common v2 gets separate storage. To develop with
sibling checkouts, use `"shards": { "common": "local:../Common" }`.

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
separate manifests. The embedded package declares the runtime in `shards`.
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

Either type can depend on either type. Declare direct dependencies in `shards`.
For example, a registry runtime can use an embedded counter to assign keys.

```json
{
  "kind": "shard",
  "shardType": "runtime",
  "name": "registry",
  "version": "1.0.0",
  "shards": { "counter": "^3.0.0" }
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
- Dependency aliases are private to the runtime implementation. Keep dependency types out of exported interfaces. Cycles are rejected.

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
  "shards": { "common": "local:../Common" },
  "build": {
    "publicDependencyModuleNames": ["Core", "Json"],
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
- Omitting `build` uses public `Core` and private
  `CoreUObject` and `Engine`. Providing `build` replaces those lists. `Core`
  is added publicly unless you explicitly list it. Private reflection adds
  `CoreUObject` privately unless the runtime already links it. Use each module name once.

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
Guard code that uses the test-only dependency in the runtime implementation.

```cpp
#if defined(REPORTING_TEST_JSON)
#include "Dom/JsonObject.h"
#endif
```

Each rule needs at least one filter and at least one module or definition.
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

### Declare private reflected types

For a runtime shard, put declarations in **`src/reflection.h`** at file scope.
Keep `reflection.generated.h` as the last include. Write the include even
though the file itself is generated by Unreal. Do not ship generated headers.

```cpp
// src/reflection.h
#pragma once
#include "CoreMinimal.h"
#include "reflection.generated.h"

USTRUCT()
struct FCounter
{
    GENERATED_BODY()

    UPROPERTY()
    int32 Value = 0;
};

UCLASS(Transient)
class UCounterStore : public UObject
{
    GENERATED_BODY()

public:
    UPROPERTY()
    FCounter Counter;

    UFUNCTION()
    int32 Next() { return ++Counter.Value; }
};
```

The generated runtime includes the private types before each implementation
file. Use their original names inside `UAPKG_RUNTIME`. Export a function such as
`UAPKG_EXPORT int32 FirstValue();` from `include/shard.h`.

```cpp
// src/Counter.cpp
namespace UAPKG_RUNTIME
{
    int32 FirstValue()
    {
        return NewObject<UCounterStore>()->Next();
    }
}
```

Run `uapkg sync` after adding, editing or removing `src/reflection.h`.
uapkg generates a private header with a unique filename and concrete type
names per resolved runtime. It supplies C++ aliases in the runtime namespace
and leaves Unreal's `bAllowUETypesInNamespaces` setting unchanged.

- Use literal, unconditional declarations at file scope. Start each UHT
  declaration on its own line. Include required Unreal headers directly.
  Use `UENUM()` with `enum class`, and declare both the U and I classes of
  a `UINTERFACE`. For a standalone dynamic delegate, add `UDELEGATE()`.
- Inside this header, uapkg rewrites matching identifier tokens, including
  references between declarations. Avoid unrelated uses of those names,
  declarations hidden in macros and shard-relative includes. Keep method bodies
  that need the concrete type name, such as constructors, in the header.
- Keep these types out of `include/shard.h`, asset references, saved object
  paths and other modules' reflected declarations. Their names can change
  when the resolved runtime changes. Do not include `src/reflection.h` directly.
  Embedded shards may use existing engine types but cannot declare reflected types.
- `VMODULE` requires an engine with Verse interop support. The UE 5.7.3 installed
  build used for testing lacks `VerseInteropMacros.h`. Ordinary Unreal reflection
  has no such dependency.

When updating the recognized declarations, check UE 5.7.3 under `Engine/Source`.
UnrealBuildTool discovers headers using `ReflectionMarkupRegex` in
`Programs/UnrealBuildTool/System/SourceFileMetadataCache.cs`. Member and body
macros are in `Runtime/CoreUObject/Public/UObject/ObjectMacros.h`. Dynamic
delegates and additional keywords come from `Programs/Shared/EpicGames.UHT/Parsers/`.

### Build and maintain runtime shards

Run `uapkg install` from the host project after changing a dependency, the
entry headers or module settings. The installer generates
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
  Keep reflected declarations private. Avoid static initialization with side effects.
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
`uapkg install` after adding or removing C++ source files or entry headers to regenerate wrappers.
Patch capture includes new files under `include/` and `src/` by default.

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

## Refresh C++ sources offline

| Change                                                                                         | Next step                    |
| ---------------------------------------------------------------------------------------------- | ---------------------------- |
| Edit an existing implementation or supporting header                                           | Build normally               |
| Add, edit or remove a runtime shard's `src/reflection.h`                                       | Run `uapkg sync` and rebuild |
| Add, rename, move or remove a `.cpp` under `src/`                                              | Run `uapkg sync` and rebuild |
| Change dependencies, entry headers, aliases or module settings, or lose the installation state | Run `uapkg install`          |

Run `uapkg sync` from the host project or a workspace member. It uses the
installed graph and regenerates wrappers, runtime modules and enabled IDE
navigation locally. It leaves the manifest and lockfile untouched and skips
registry requests, lifecycle hooks and host integrations. `uapkg sync --json`
reports the number of bound shards, runtimes and consumers. A vendored
project must pass its inventory checks first. Capture edits to managed
sources as patches. Commit updated vendored bindings with your source changes.

When UnrealBuildTool evaluates module rules, it compares the selected shard
source lists with the generated bindings. The diagnostic identifies the
package, consumer, added or removed files and the command to run. A cached
Unreal makefile can skip the rules and silently miss an addition. **Run
`uapkg sync` after a file list change even if the build reports that it is
up to date.** Generated wrappers also report a missing source during compilation.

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

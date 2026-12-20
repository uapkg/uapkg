---
'@uapkg/cli': patch
---

Runtime shard reflection is now an opt-in experiment. Add `"experimental": { "runtimeShardReflection": true }` to the runtime and every consuming manifest, including the project. Use `uapkg experimental list` with optional `--json` to inspect the nearest manifest. Installs validate each dependency path against the selected registry versions and package contents. This unstable feature may be removed and is unsuitable for production.

Runtime shards can declare private Unreal types across headers under `src/reflection/` or in `src/reflection.h`. Mark references between reflected types with `UAPKG_REFLECTED(Type)` so unrelated C++ names stay intact. Include only the types an implementation needs through `uapkg/reflection/` and define reflected methods in `.cpp` files. Each runtime version gets unique native headers and types, including in vendored builds. Run `uapkg sync` after editing reflection headers. The IDE index now follows runtime implementations and reflected members to the original shard sources.

Runtime shards can expose Unreal types under `include/reflection/`. Import selected headers by package name and use readable dependency types in C++ and reflected declarations. Run `uapkg sync` after editing a public runtime header.

Shard authors must list direct dependencies in `build.privateShards` or `build.publicShards`. New additions default to private. Use `uapkg add --shard <name> --public` for a public dependency. Removal cleans up both lists. Use `build.conditions` to switch visibility between targets, guard literal imports in C++, and select entire runtime reflection headers with `reflectionHeaders`. UnrealBuildTool links active public dependencies transitively.

Runtime shards can define optional callbacks in `src/lifecycle.cpp`. Use `Startup` and `EngineReady` to initialize shared resources. Signal workers in `EngineStopRequested` and `ShutdownRequested` before releasing resources in `EngineStopping` and `Shutdown`. Final cleanup follows Unreal's native module shutdown order. Use ordinary C++ objects for state owned by each consumer.

A generated bootstrap starts selected dependencies in order for each target. Manual module loads and explicit plugin mounts now prepare their runtime dependencies automatically on the game thread. Consumers that can start before the bootstrap still need `uapkg::StartRuntimes()`. Startup warnings identify the consumer, phase and missing package versions.

Runtime shards now default to `Core` alone. uapkg adds `CoreUObject` privately for private reflection and publicly for public reflection. If your shard relied on the previous defaults, declare `Engine` or any other required modules in `build`, including `CoreUObject` for a runtime that uses existing UObject types without declaring reflected types of its own.

Runtimes with `src/lifecycle.cpp` can guard operations with `UAPKG_REQUIRE_STARTED()` or `UAPKG_REQUIRE_ENGINE_READY(fallback)`. Each version waits for guarded calls to finish before releasing resources, including in Shipping. Logging builds report premature calls, constructor context when available and stalled shutdown.

Unreal's module manager now loads each resolved runtime once, including ordinary C++ runtimes without lifecycle callbacks. The runtime stays loaded until application shutdown, even when its last consumer unloads. Before unloading a plugin, finish its work, disconnect callbacks and ensure their stored delegates can be destroyed safely. Dynamically unloading the generated runtime itself remains unsupported.

On supported Win64 Editor builds with MSVC, generated runtime DLLs get stable image versions so Live Coding can tell similar modules apart. The build rules respect explicit linker settings, and the Editor warns if two runtime DLLs still have the same Live Coding identity. Unchanged syncs preserve the assigned versions.

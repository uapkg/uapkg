# Experimental features

Experiments are **disabled by default**. Avoid them in production. An experiment can change or disappear, and installing a new CLI may require you to change your manifests or dependencies.

## Discover available experiments

```shell
uapkg experimental list
uapkg experimental list --json
```

These commands read the nearest `uapkg.json`. Outside a package they show the defaults. They do not install packages or contact a registry. Run the command from a workspace member to see that member's own settings. Listing features does not validate a project's entire dependency graph.

| Manifest key                                                         | Where the feature takes effect        | Who must opt in                                                             |
| -------------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------- |
| [`runtimeShardReflection`](experimental/runtime-shard-reflection.md) | Runtime shards declaring Unreal types | The declaring shard and every consumer on every path, including the project |

## Authorize a feature

Set a boolean in each participating manifest. Only exact names are accepted. Omission and `false` leave the feature disabled. Unrecognized keys fail validation even when their value is `false`. Check spelling, run `uapkg experimental list` and check the CLI version. Retired names are reserved for migration diagnostics.

```json
{
  "experimental": {
    "runtimeShardReflection": true
  }
}
```

If Game depends on Shop, Shop uses Pricing and Pricing uses a reflected Inventory runtime, all four manifests need the flag. This includes plain C++ or embedded intermediaries. Any other consumer of Inventory must also opt in. Unrelated packages keep the defaults. Each opt-in authorizes that package's participation. It cannot enable a feature inside another package. Build conditions select what Unreal compiles. Consent applies to the entire resolved graph, including inactive target branches and workspace members.

Run `uapkg install` after changing the graph. Missing consent stops resolution with a dependency path. Choose a compatible version or obtain an opted-in release from the package author. The CLI never edits an installed dependency to grant consent. A flag authorizes experimentation and does not relax the rules for a package kind.

With reflection disabled, a runtime's `build.conditions[].reflectionHeaders` entry produces a warning and is ignored. Other settings and filters remain active. A reflected declaration such as `UCLASS()` still fails with the offending file and line. Move it to a plugin, use plain C++, or opt in along every path.

## Distribution and verification

Registry maintainers mirror the enabled `experimental` object on each relevant `versions[version]` entry alongside its dependency information. Different releases of the same package can have different requirements. The resolver checks those declarations before downloading registry archives and verifies them against the package. Git and local sources supply their own manifests. A temporary link must match the selected release's authorizations.

The lockfile records the project's opt-ins and the selected plugin and shard opt-ins. Reinstall to change them. Frozen installs, offline sync and vendor verification cannot grant missing permissions. A vendored Unreal build uses the snapshot generated during installation.

## Maintaining an experiment

Keep the typed definition in `packages/uapkg-common-schema/src/experimental/` and use `manifestContext(manifest).experiments.has(Experiments.RuntimeShardReflection)` to inspect a manifest. Each definition describes its audience and propagation policy. The current policy checks every consumer edge. Put feature-specific parsing and generation in the packages' `experimental/runtime-reflection/` directories. When retiring a feature, remove its definition and integration points, record its identifier and migration advice in `experimentHistory`, and update this page.

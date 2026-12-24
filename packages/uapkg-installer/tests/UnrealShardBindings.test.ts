import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { ok } from '@uapkg/diagnostics';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import { PackageManifest } from '@uapkg/package-manifest';
import type { RegistryCore } from '@uapkg/registry-core';
import { Installer } from '../src/core/Installer.ts';
import { writeShardBindings } from '../src/shards/ShardBindings.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

const engine = process.env.UAPKG_UNREAL_ENGINE_ROOT;

async function makeProject(root: string) {
  const { consumers, nodes } = await shardProbe(root, join(root, 'Vendor'));
  // Inventory gets v1 through the legacy facade and v2 through two paths.
  nodes.v1!.build = {
    privateDependencyModuleNames: ['Json'],
    conditions: [{ target: 'Editor', privateDependencyModuleNames: ['Projects'] }],
  };
  nodes.v2!.build = { privateDependencyModuleNames: ['Core'], dynamicallyLoadedModuleNames: ['ImageWrapper'] };
  nodes['via-modern']!.build = { publicShards: ['counter'], dynamicallyLoadedModuleNames: ['ImageWrapper'] };
  // The runtime embeds two versions and reaches v2 twice. Inventory and the game
  // must agree on its storage without sharing their own embedded copies.
  const registry = join(root, 'Vendor/registry');
  nodes.registry = {
    name: 'registry',
    version: '1.0.0',
    directory: registry,
    experimental: { runtimeShardReflection: true },
    shardType: 'runtime',
    build: { privateShards: ['counter', '@scope/legacy', 'via-modern'] },
    shards: { counter: 'v2', '@scope/legacy': '@scope/legacy', 'via-modern': 'via-modern' },
  };
  consumers[0]!.shards.registry = 'registry';
  await put(
    join(registry, 'include/shard.h'),
    `#pragma once
namespace UAPKG_RUNTIME { UAPKG_EXPORT int* Current(); UAPKG_EXPORT int* Previous(); }
`,
  );
  await put(
    join(registry, 'src/reflection/Data/Store.h'),
    `#pragma once
#include "CoreMinimal.h"
#include "Store.generated.h"

UCLASS(Transient)
class UProbeStore : public UObject {
    GENERATED_BODY()
public:
    UAPKG_REFLECTED(UProbeStore)();
    virtual ~UAPKG_REFLECTED(UProbeStore)() override;
    UFUNCTION()
    static int32 Next(int32 Value);
};
`,
  );
  await put(
    join(registry, 'src/Store.cpp'),
    `#include "uapkg/reflection/Data/Store.h"
using UAPKG_RUNTIME::UProbeStore;
// The generated name stays private. A friend declaration can use the alias directly.
class FProbeStorage {
    friend UProbeStore;
    static int32 Next(int32 Value) { return Value + 1; }
};
UProbeStore::UAPKG_REFLECTED(UProbeStore)() = default;
UProbeStore::~UAPKG_REFLECTED(UProbeStore)() = default;
int32 UProbeStore::Next(int32 Value) { return FProbeStorage::Next(Value); }
namespace UAPKG_RUNTIME {
    int32 Next(int32 Value) { return UProbeStore::Next(Value); }
}
`,
  );
  await put(
    join(registry, 'src/Common.cpp'),
    `#include "../include/shard.h"
// Including Store.h automatically here would shadow the intended UProbeStore.
namespace OtherLibrary { struct UProbeStore { int32 Value; }; }
namespace UAPKG_RUNTIME {
    int32 Next(int32 Value);
    int* Current() {
        using namespace OtherLibrary;
        UProbeStore Local{1};
        return deps::pkg::counter::Version() == Next(Local.Value) && deps::pkg::counter::Counter() == deps::pkg::via_modern::Counter()
            ? deps::pkg::counter::Counter() : nullptr;
    }
    int* Previous() {
        return deps::org::scope::legacy::Version() == 1 ? deps::org::scope::legacy::Counter() : nullptr;
    }
}
`,
  );
  const declaration = (owner: string, folder: string) => 'local:' + relative(owner, folder).split(sep).join('/');
  const requirements = (owner: string, edges: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(edges).map(([name, id]) => [
        name,
        name === 'counter'
          ? id === 'v2'
            ? 'catalog:'
            : '^1'
          : name === 'via-modern' || name === 'registry'
            ? 'workspace:^'
            : declaration(owner, nodes[id]!.directory),
      ]),
    );
  const dependencies: Record<string, string> = {};
  for (const node of Object.values(nodes)) {
    await put(
      join(node.directory, 'uapkg.json'),
      JSON.stringify({
        name: node.name,
        kind: 'shard',
        experimental: node.experimental,
        shardType: node.shardType,
        version: node.version,
        dependencies: requirements(node.directory, node.shards),
        build: node.build,
      }),
    );
  }
  const plugins = consumers.map(({ directory }) => ({ Name: basename(directory), Enabled: true }));
  await mkdir(join(root, 'Content'));
  await mkdir(join(root, 'Config'));
  const project = join(root, 'ShardProbe.uproject');
  await put(
    project,
    JSON.stringify({ FileVersion: 3, Modules: [{ Name: 'ShardProbe', Type: 'Runtime' }], Plugins: plugins }),
  );
  for (const { directory, shards } of consumers) {
    const name = basename(directory);
    dependencies[name.toLowerCase()] = name === 'Serialization' ? declaration(root, directory) : 'workspace:*';
    await put(
      join(directory, 'uapkg.json'),
      JSON.stringify({
        name: name.toLowerCase(),
        kind: 'plugin',
        version: '1.0.0',
        experimental: shards.registry ? { runtimeShardReflection: true } : undefined,
        dependencies: requirements(directory, shards),
      }),
    );
    const module = name + 'Counter';
    const src = join(directory, 'Source', module);
    await put(
      join(directory, name + '.uplugin'),
      JSON.stringify({
        FileVersion: 3,
        Version: 1,
        FriendlyName: name,
        Modules: [{ Name: module, Type: 'Runtime' }],
      }),
    );
    await put(
      join(src, module + '.Build.cs'),
      `using UnrealBuildTool;
public class ${module} : ModuleRules {
    public ${module}(ReadOnlyTargetRules Target) : base(Target) {
        PrivateDependencyModuleNames.Add("Core");
        UnityFileTypes |= UnityFileType.CXX;
        Uapkg.AddShards(this, ConditionalAddModuleDirectory, ${Object.keys(shards)
          .reverse()
          .map((key) => JSON.stringify(key))
          .join(', ')});
        // Re-selecting a previously visited node must not import it a second time.
        Uapkg.AddShard(this, "counter", ConditionalAddModuleDirectory);
        if (PrivateDependencyModuleNames.FindAll(n => n == "Core").Count != 1 ||
            PrivateDependencyModuleNames.FindAll(n => n == "Json").Count != ${name === 'Crafting' ? 0 : 1} ||
            PrivateDependencyModuleNames.FindAll(n => n == "Projects").Count != (Target.Type == TargetType.Editor ? ${name === 'Crafting' ? 0 : 1} : 0) ||
            DynamicallyLoadedModuleNames.FindAll(n => n == "ImageWrapper").Count != ${name === 'Serialization' ? 0 : 1})
            throw new BuildException("Incorrect shard dependencies for ${module}");
        PrivateDefinitions.Add("PROBE_OWNER=${name}");
    }
}
`,
    );
    // This caller compiles separately from the unity .cpp translation unit.
    await put(
      join(src, 'Private', 'Second' + name + '.cxx'),
      `#include "uapkg/counter.h"
int* Second${name}() { return uapkg::pkg::counter::Counter(); }
`,
    );
    await put(
      join(src, 'Public', module + '.h'),
      `#pragma once
${module.toUpperCase()}_API int* Probe${name}();
${name === 'Inventory' ? 'INVENTORYCOUNTER_API int* ProbeLegacy(); INVENTORYCOUNTER_API int* ProbeRegistry();' : ''}
`,
    );
    await put(
      join(src, 'Private', module + '.cpp'),
      `#include "${module}.h"
#include "Modules/ModuleManager.h"
#include "uapkg/counter.h"
IMPLEMENT_MODULE(FDefaultModuleImpl, ${module})
${
  name === 'Inventory'
    ? `
#include "uapkg/@scope/legacy.h"
#include "uapkg/via-modern.h"
#include "uapkg/registry.h"
int* ProbeRegistry() { return uapkg::pkg::registry::Current(); }
int* ProbeLegacy() { return uapkg::org::scope::legacy::Counter(); }
static bool Nested() {
    return uapkg::org::scope::legacy::Version() == 1 && uapkg::pkg::via_modern::Version() == 2
        && uapkg::org::scope::legacy::Counter() != uapkg::pkg::counter::Counter()
        && uapkg::pkg::via_modern::Counter() == uapkg::pkg::counter::Counter();
}`
    : ''
}
int* Second${name}();
int* Probe${name}() {
    if (Second${name}() != uapkg::pkg::counter::Counter()) return nullptr;
    if (uapkg::pkg::counter::Version() != ${name === 'Serialization' ? 1 : 2}${name === 'Inventory' ? ' || !Nested()' : ''}) return nullptr;
    return uapkg::pkg::counter::Counter();
}
`,
    );
  }
  for (const type of ['Editor', 'Game']) {
    const target = type === 'Editor' ? 'ShardProbeEditor' : 'ShardProbe';
    await put(
      join(root, 'Source', target + '.Target.cs'),
      `using UnrealBuildTool;
public class ${target}Target : TargetRules {
    public ${target}Target(TargetInfo target) : base(target) {
        Type = TargetType.${type};
        DefaultBuildSettings = BuildSettingsVersion.V6;
        IncludeOrderVersion = EngineIncludeOrderVersion.Unreal5_7;
        ExtraModuleNames.Add("ShardProbe");
    }
}
`,
    );
  }
  const src = join(root, 'Source/ShardProbe');
  await put(
    join(src, 'ShardProbe.Build.cs'),
    `using UnrealBuildTool;
public class ShardProbe : ModuleRules {
    public ShardProbe(ReadOnlyTargetRules Target) : base(Target) {
        PrivateDependencyModuleNames.AddRange(new [] { "Core", "CoreUObject", "Engine",
            "InventoryCounter", "CraftingCounter", "SerializationCounter" });
        Uapkg.AddShards(this, ConditionalAddModuleDirectory, "counter", "registry");
        PrivateDefinitions.Add("PROBE_OWNER=Game");
    }
}
`,
  );
  await put(
    join(src, 'ShardCheckCommandlet.h'),
    `#pragma once
#include "CoreMinimal.h"
#include "Commandlets/Commandlet.h"
#include "ShardCheckCommandlet.generated.h"
UCLASS()
class UShardCheckCommandlet : public UCommandlet {
    GENERATED_BODY()
public:
    virtual int32 Main(const FString& Params) override;
};
`,
  );
  await put(
    join(src, 'ShardCheckCommandlet.cpp'),
    `#include "ShardCheckCommandlet.h"
#include "InventoryCounter.h"
#include "CraftingCounter.h"
#include "SerializationCounter.h"
#include "uapkg/counter.h"
#include "uapkg/registry.h"
#include <cstdlib>
IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, ShardProbe, "ShardProbe");
static int CheckCounters() {
    int *I = ProbeInventory(), *C = ProbeCrafting(), *S = ProbeSerialization();
    if (!I || !C || !S || I == C || I == S || C == S) return 1;
    int* L = ProbeLegacy();
    if (!L || L == I || L == C || L == S) return 4;
    int* G = uapkg::pkg::counter::Counter();
    if (uapkg::pkg::counter::Version() != 1 || !G || G == I || G == C || G == S || G == L || ++*G != 1) return 5;
    int* R = uapkg::pkg::registry::Current();
    int* P = uapkg::pkg::registry::Previous();
    if (!R || !P || R == P || R != ProbeRegistry() || R == I || R == C || P == G || P == L || P == S) return 6;
    if (++*R != 1 || ++*ProbeRegistry() != 2 || ++*P != 1) return 7;
    if (++*I != 1 || ++*C != 1 || ++*S != 1 || ++*L != 1) return 2;
    return ++*ProbeInventory() == 2 && ++*ProbeCrafting() == 2 && ++*ProbeSerialization() == 2 && ++*ProbeLegacy() == 2 ? 0 : 3;
}
int32 UShardCheckCommandlet::Main(const FString&) { return CheckCounters(); }
#if !WITH_EDITOR
// Run the actual linked executable before it requests cooked game content.
struct FGameCheck { FGameCheck() { std::_Exit(CheckCounters()); } };
static FGameCheck GameCheck;
#endif
`,
  );
  // Exercise the real manifest resolver and installer before starting UBT.
  await put(
    join(root, 'uapkg.json'),
    JSON.stringify({
      experimental: { runtimeShardReflection: true },
      name: 'shard-probe',
      kind: 'project',
      version: '1.0.0',
      workspaces: ['Plugins/*', 'Vendor/via-modern', 'Vendor/registry'],
      catalog: { counter: '^2' },
      catalogs: { legacy: { counter: '^1' } },
      dependencies: { ...dependencies, registry: 'workspace:*', counter: 'catalog:legacy' },
      overrides: { 'counter@1.0.0': 'link:./Vendor/counter-v1', 'counter@^2': 'link:./Vendor/counter-v2' },
    }),
  );
  // The two version-specific overrides supply the sources. No archive download is necessary.
  const release = {
    meta: { publishedAt: 1700000000 },
    releaseFiles: {
      package: {
        url: 'https://example.invalid/counter.tgz',
        integrity: { hash: 'sha256:' + 'a'.repeat(64), size: 1 },
      },
    },
  };
  const counter = PackageRegistryManifestSchema.parse({
    name: 'counter',
    kind: 'shard',
    packageSource: { type: 'git', url: 'https://example.invalid/counter' },
    versions: { '1.0.0': release, '2.0.0': release },
  });
  const registryCore = {
    getOrCreateRegistry: () => ok({ getPackageManifest: async () => ok(counter) }),
  } as unknown as RegistryCore;
  const resolved = await new PackageManifest({ manifestRoot: root, registryCore }).installWithReport();
  if (!resolved.ok) throw new Error(JSON.stringify(resolved.diagnostics));
  expect(Object.keys(resolved.value.lockfile.workspaces!.members).sort()).toEqual([
    'crafting',
    'inventory',
    'registry',
    'via-modern',
  ]);
  const installer = new Installer({
    registryCore,
    config: { get: () => undefined } as unknown as ConstructorParameters<typeof Installer>[0]['config'],
  });
  const result = await installer.execute(resolved.value.lockfile, null, {
    manifestRoot: root,
    manifest: resolved.value.manifest,
    rootDependencies: Object.keys(dependencies),
  });
  if (!result.ok || result.value.failed.length) throw new Error(JSON.stringify(result.diagnostics));
  expect(result.diagnostics.map((d) => d.code)).not.toContain('SHARD_INDEX_UNAVAILABLE');
  // Exercise the portable renderer separately. The fixture's temporary version
  // overrides are intentionally unsuitable for a full vendor install.
  consumers.push({ directory: root, shards: { counter: 'v1', registry: 'registry' } });
  const vendor = () => writeShardBindings(root, consumers, nodes, true, undefined, 'vendor');
  return { project, vendor };
}

interface RiderModule {
  Directory: string;
  Rules: string;
  DynamicallyLoadedModules?: string[];
  PrivateDefinitions: string[];
  PrivateIncludePaths: string[];
}

/** Inspect UBT's exported model, independent of Rider's caches and the generator's internal plan. */
async function riderModules(root: string) {
  const file = join(root, 'Intermediate/ProjectFiles/.Rider/Win64/Development/Editor/ShardProbe.json');
  const modules: Record<string, RiderModule> = JSON.parse(
    (await readFile(file, 'utf8')).replace(/^\uFEFF/, ''),
  ).Modules;
  return modules;
}

async function inspectRiderExport(root: string, bindingRoot: 'state' | 'bindings' = 'state') {
  const modules = await riderModules(root);
  const owners = {
    ShardProbe: ['counter-v1', 'registry'],
    SerializationCounter: ['counter-v1'],
    CraftingCounter: ['counter-v2'],
    InventoryCounter: ['counter-v2', '@scope/legacy', 'via-modern', 'registry'],
  };
  const isView = (name: string) => name.startsWith('UapkgIndex_');
  const views = new Set<string>();
  const aliases = new Set<string>();
  const state = join(root, '.uapkg/state');
  const lifecycle = join(root, '.uapkg', bindingRoot, 'shards/lifecycle');
  expect(await readFile(join(lifecycle, 'uapkg/lifecycle.h'), 'utf8')).toContain('#include "lifecycle.hpp"');
  for (const [name, direct] of Object.entries(owners)) {
    const owner = modules[name];
    const linked = (owner.DynamicallyLoadedModules ?? []).filter(isView);
    expect(linked).toHaveLength(1);
    const [viewName] = linked;
    const view = modules[viewName];
    views.add(viewName);
    expect(view.Directory).toBe(join(root, 'Source/UapkgIndex', viewName));
    expect(view.Rules).toBe(join(view.Directory, viewName + '.Build.cs'));
    // The flag is set after AddShard. It must reach only this module's own view.
    const flags = (entry: RiderModule) =>
      entry.PrivateDefinitions.filter((d) =>
        /^(PROBE_OWNER=|UAPKG_SHARD_NS_|UAPKG_PUBLIC_|UAPKG_PRIVATE_)/.test(d),
      ).sort();
    expect(flags(view)).toEqual(flags(owner));
    expect(flags(view)).toContain('PROBE_OWNER=' + (name === 'ShardProbe' ? 'Game' : name.replace(/Counter$/, '')));
    const imports = join(state, 'i', 'imports');
    expect(owner.PrivateIncludePaths).toContain(imports);
    expect(view.PrivateIncludePaths).toContain(imports);
    // The lifecycle header is shared by all consumers, independent of their direct shard aliases.
    for (const module of [owner, view]) {
      expect(module.PrivateIncludePaths.filter((p) => p === lifecycle)).toHaveLength(1);
    }
    const includes = owner.PrivateIncludePaths.filter(
      (p) => p.startsWith(state + sep) && p !== imports && p !== lifecycle,
    );
    expect(includes).toHaveLength(direct.length);
    const targets: string[] = [];
    for (const include of includes) {
      expect(view.PrivateIncludePaths).toContain(include);
      const alias = dirname(include);
      expect(dirname(alias)).toBe(join(state, 'i'));
      expect(aliases.has(alias)).toBe(false);
      aliases.add(alias);
      const header = await realpath(join(alias, 's/include/shard.h'));
      targets.push(
        relative(join(root, 'Vendor'), dirname(dirname(header)))
          .split(sep)
          .join('/'),
      );
    }
    expect(targets.sort()).toEqual([...direct].sort());

    const sources: string[] = [];
    for (const unit of await readdir(view.Directory)) {
      if (!unit.endsWith('.cpp')) continue;
      const text = await readFile(join(view.Directory, unit), 'utf8');
      expect(text).toContain('#define UAPKG_EMBEDDED uapkg_shard_' + name + '_');
      const source = text.match(/#include "([^"]+\/s\/src\/[^"]+\.cpp)"/)?.[1];
      if (!source) throw new Error('Missing linked shard source in ' + unit);
      sources.push(
        relative(join(root, 'Vendor'), await realpath(source))
          .split(sep)
          .join('/'),
      );
    }
    // Inventory uses v2 directly and through via-modern, and v1 only through @scope/legacy.
    const versions =
      name === 'InventoryCounter' ? ['counter-v1', 'counter-v2'] : direct.filter((v) => v !== 'registry');
    expect(sources.sort()).toEqual(versions.flatMap((v) => [v + '/src/Common.cpp', v + '/src/nested/Common.cpp']));
  }
  const runtimes = Object.keys(modules).filter((name) => name.startsWith('UapkgRt_'));
  expect(runtimes).toHaveLength(1);
  const runtime = modules[runtimes[0]!];
  const linked = runtime.DynamicallyLoadedModules?.filter(isView);
  expect(linked).toHaveLength(1);
  const view = linked![0]!;
  views.add(view);
  const include = modules[view].PrivateIncludePaths.find((path) => path.startsWith(join(state, 'i') + sep))!;
  const forward = await readFile(join(include, 'uapkg/reflection/Data/Store.h'), 'utf8');
  expect(forward).toContain('/s/src/reflection/Data/Store.h');
  expect(forward).not.toContain('UapkgReflection_');
  expect(views.size).toBe(Object.keys(owners).length + 1);
  expect(Object.keys(modules).filter(isView).sort()).toEqual([...views].sort());
  return { views, aliases };
}

// Point UAPKG_UNREAL_ENGINE_ROOT at an installed UE 5.7 directory containing Engine.
it.skipIf(!engine || process.platform !== 'win32')(
  'exports isolated Rider views and runs independent unity Editor and monolithic Game targets',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'ua-'));
    const binaries = join(engine!, 'Engine/Binaries');
    const options = { cwd: root, windowsHide: true, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 };
    try {
      const { project, vendor } = await makeProject(root);
      const ubt = join(binaries, 'DotNET/UnrealBuildTool/UnrealBuildTool.dll');
      const exportModel = () => {
        execFileSync(
          'dotnet',
          [
            ubt,
            '-ProjectFiles',
            '-Rider',
            '-Game',
            '-Engine',
            '-Project=' + project,
            '-Platforms=Win64',
            '-TargetTypes=Editor',
            '-TargetConfigurations=Development',
            '-ProjectNames=ShardProbe',
            '-WaitMutex',
          ],
          options,
        );
      };
      exportModel();
      const initial = await inspectRiderExport(root);
      await rm(join(root, 'Intermediate'), { recursive: true, maxRetries: 3 });
      exportModel();
      expect(await inspectRiderExport(root)).toEqual(initial);
      for (const target of ['ShardProbeEditor', 'ShardProbe']) {
        if (target === 'ShardProbe') {
          await vendor();
          exportModel();
          await inspectRiderExport(root, 'bindings');
          const map = join(root, '.uapkg/state/shard-index/views.json');
          const current = JSON.parse(await readFile(map, 'utf8'));
          for (const stale of [{ graph: 'old' }, { project: root + '-moved' }]) {
            await put(map, JSON.stringify({ ...current, ...stale }));
            exportModel();
            const owner = (await riderModules(root)).ShardProbe;
            expect((owner.DynamicallyLoadedModules ?? []).some((name) => name.startsWith('UapkgIndex_'))).toBe(false);
            expect(
              owner.PrivateIncludePaths.some((path) => path.startsWith(join(root, '.uapkg/bindings/shards'))),
            ).toBe(true);
          }
          // A clean vendor checkout has neither a project link nor local installer state.
          await unlink(join(root, 'Source/UapkgIndex'));
          await rename(join(root, '.uapkg/state'), join(root, 'disabled-state'));
          await rm(join(root, 'Intermediate'), { recursive: true, maxRetries: 3 });
        }
        const log = execFileSync(
          'dotnet',
          [
            ubt,
            target,
            'Win64',
            'Development',
            '-Project=' + project,
            '-WaitMutex',
            '-NoUBA',
            '-ForceUnity',
            '-DisableAdaptiveUnity',
            '-MaxParallelActions=6',
          ],
          options,
        ).toString();
        expect(log).toContain('Module.InventoryCounter.cpp');
        expect(log).toMatch(/uapkg_\w+\.cxx/);
        expect(log).not.toMatch(/Compile .*?(?:UapkgIndex_|u_[0-9a-f]+\.cpp)/);
        if (target === 'ShardProbeEditor') {
          execFileSync(
            join(binaries, 'Win64/UnrealEditor-Cmd.exe'),
            [project, '-run=ShardCheck', '-nosound', '-nullrhi', '-unattended', '-nop4', '-nosplash'],
            options,
          );
        } else {
          execFileSync(join(root, 'Binaries/Win64/ShardProbe.exe'), [], options);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  900_000,
);

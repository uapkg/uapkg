import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { ok } from '@uapkg/diagnostics';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import { PackageManifest } from '@uapkg/package-manifest';
import type { RegistryCore } from '@uapkg/registry-core';
import { Installer } from '../src/core/Installer.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

const engine = process.env.UAPKG_UNREAL_ENGINE_ROOT;

async function makeProject(root: string) {
  const { consumers, nodes } = await shardProbe(root, join(root, 'Vendor'));
  const declaration = (owner: string, folder: string) => 'local:' + relative(owner, folder).split(sep).join('/');
  const requirements = (owner: string, edges: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(edges).map(([name, id]) => [
        name,
        name === 'counter'
          ? id === 'v2'
            ? 'catalog:'
            : '^1'
          : name === 'via-modern'
            ? 'workspace:^'
            : declaration(owner, nodes[id]!.directory),
      ]),
    );
  const dependencies: Record<string, string> = {};
  for (const [id, node] of Object.entries(nodes)) {
    await put(
      join(node.directory, 'uapkg.json'),
      JSON.stringify({
        name: node.name,
        kind: 'shard',
        version: id === 'v2' ? '2.0.0' : '1.0.0',
        shards: requirements(node.directory, node.shards),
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
        shards: requirements(directory, shards),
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
        ${Object.keys(shards)
          .map((key) => `Uapkg.AddShard(this, "${key}", ConditionalAddModuleDirectory);`)
          .join('\n        ')}
    }
}
`,
    );
    // This caller compiles separately from the unity .cpp translation unit.
    await put(
      join(src, 'Private', 'Second' + name + '.cxx'),
      `#include "uapkg/counter.h"
int* Second${name}() { return uapkg::counter::Counter(); }
`,
    );
    await put(
      join(src, 'Public', module + '.h'),
      `#pragma once
${module.toUpperCase()}_API int* Probe${name}();
${name === 'Inventory' ? 'INVENTORYCOUNTER_API int* ProbeLegacy();' : ''}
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
int* ProbeLegacy() { return uapkg::scope_legacy::Counter(); }
static bool Nested() {
    return uapkg::scope_legacy::Version() == 1 && uapkg::via_modern::Version() == 2
        && uapkg::scope_legacy::Counter() != uapkg::counter::Counter()
        && uapkg::via_modern::Counter() == uapkg::counter::Counter();
}`
    : ''
}
int* Second${name}();
int* Probe${name}() {
    if (Second${name}() != uapkg::counter::Counter()) return nullptr;
    if (uapkg::counter::Version() != ${name === 'Serialization' ? 1 : 2}${name === 'Inventory' ? ' || !Nested()' : ''}) return nullptr;
    return uapkg::counter::Counter();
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
        Uapkg.AddShard(this, "counter", ConditionalAddModuleDirectory);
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
#include <cstdlib>
IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, ShardProbe, "ShardProbe");
static int CheckCounters() {
    int *I = ProbeInventory(), *C = ProbeCrafting(), *S = ProbeSerialization();
    if (!I || !C || !S || I == C || I == S || C == S) return 1;
    int* L = ProbeLegacy();
    if (!L || L == I || L == C || L == S) return 4;
    int* G = uapkg::counter::Counter();
    if (uapkg::counter::Version() != 1 || !G || G == I || G == C || G == S || G == L || ++*G != 1) return 5;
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
      name: 'shard-probe',
      kind: 'project',
      version: '1.0.0',
      dependencies,
      workspaces: ['Plugins/*', 'Vendor/via-modern'],
      catalog: { counter: '^2' },
      catalogs: { legacy: { counter: '^1' } },
      shards: { counter: 'catalog:legacy' },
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
  return project;
}

// Point UAPKG_UNREAL_ENGINE_ROOT at an installed UE 5.7 directory containing Engine.
it.skipIf(!engine || process.platform !== 'win32')(
  'isolates root, workspace and local plugin counters in unity Editor and monolithic Game targets',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'ua-'));
    const binaries = join(engine!, 'Engine/Binaries');
    const options = { cwd: root, windowsHide: true, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 };
    try {
      const project = await makeProject(root);
      for (const target of ['ShardProbeEditor', 'ShardProbe']) {
        const log = execFileSync(
          'dotnet',
          [
            join(binaries, 'DotNET/UnrealBuildTool/UnrealBuildTool.dll'),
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

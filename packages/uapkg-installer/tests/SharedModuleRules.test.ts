import { join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import type { ShardBindingNode } from '../src/shards/ShardBindings.ts';
import { runtimeName, token } from '../src/shards/ShardCpp.ts';
import { shardGraph } from '../src/shards/ShardGraph.ts';
import { runtimeSources } from '../src/shards/ShardRuntime.ts';
import { shardRules } from '../src/shards/ShardRules.ts';

const root = join(process.cwd(), 'Game');
const runtime = (name: string, build: ShardBindingNode['build'], shards = {}): ShardBindingNode => ({
  name,
  directory: join(root, 'Shards', name),
  version: '1.0.0',
  shardType: 'runtime',

  build,
  shards,
});
function build(id: string, nodes: Record<string, ShardBindingNode>) {
  const name = runtimeName(token(id));
  const sources = runtimeSources(
    root,
    join(root, '.uapkg/state/shards'),
    token(id),
    nodes[id],
    ['src/State.cpp'],
    '32768.0',
  );
  return sources[`${name}/${name}.Build.cs`];
}

it('applies target filters at build time and propagates only direct public imports', () => {
  const conditions = [
    {
      target: 'Editor' as const,
      withEditor: true,
      withDevAutomationTests: true,
      platform: 'Win64',
      publicDependencyModuleNames: ['Json'],
      privateDependencyModuleNames: ['UnrealEd'],
      dynamicallyLoadedModuleNames: ['AssetTools'],
      privateDefinitions: ['WITH_COMMON_EDITOR=1'],
    },
  ];
  const nodes = {
    core: runtime('common', {
      conditions,
      privateDefinitions: ['WITH_COMMON=1'],
      dynamicallyLoadedModuleNames: ['ImageWrapper'],
    }),
    extra: runtime('extra', { conditions: [{ target: 'Editor', privateDependencyModuleNames: ['Projects'] }] }),
    parent: runtime('parent', {}, { common: 'core', extra: 'extra' }),
    root: runtime('root', {}, { parent: 'parent' }),
  };
  const { bindings } = shardGraph([{ directory: root, shards: { root: 'root', common: 'core' } }], nodes);
  expect(bindings[token('core')].modules).toEqual([runtimeName(token('core')), 'Core']);
  expect(bindings[token('core')].build?.conditions).toEqual(conditions);
  expect(bindings[token('parent')].build?.conditions).toBeUndefined();
  const own = build('core', nodes);
  expect(own).toContain('PrivateDefinitions.AddRange(new[] { "WITH_COMMON=1" })');
  expect(own).toContain('DynamicallyLoadedModuleNames.AddRange(new[] { "ImageWrapper" })');
  expect(own).toContain(`Uapkg.ConfigureRuntime(this, "${token('core')}", ConditionalAddModuleDirectory)`);
  expect(own).not.toMatch(/Json|UnrealEd|AssetTools|PublicDefinitions/);
  const parent = build('parent', nodes);
  expect(parent).toContain(`Uapkg.ConfigureRuntime(this, "${token('parent')}", ConditionalAddModuleDirectory)`);
  expect(parent).not.toMatch(/Json|UnrealEd|AssetTools|ImageWrapper|WITH_COMMON|Projects/);
  // Unconditional runtimes still need stale-source checks, including transitive dependencies.
  expect(build('root', nodes)).toContain(
    `Uapkg.ConfigureRuntime(this, "${token('root')}", ConditionalAddModuleDirectory)`,
  );
  const helper = shardRules()['Source/UapkgShardRules.Build.cs'];
  expect(helper).toContain('Expand(owner, graph, selected, ids)');
  expect(helper).toContain('ImportPublic(owner, selected, build)');
  expect(helper).not.toContain('PublicDefinitions.Add');
});

it('uses UBT development test flags even when performance automation has its own override', () => {
  const conditions = [
    { withDevAutomationTests: true, privateDefinitions: ['COMMON_TESTS=1'] },
    { withDevAutomationTests: false, privateDefinitions: ['COMMON_TESTS=0'] },
  ];
  const nodes = { c: runtime('common', { conditions }) };
  const { bindings } = shardGraph([{ directory: root, shards: { common: 'c' } }], nodes);
  expect(bindings[token('c')].build?.conditions).toEqual(conditions);
  const helper = shardRules()['Source/UapkgShardRules.Build.cs'];
  expect(helper).toContain(
    '!target.bForceDisableAutomationTests && (target.bForceCompileDevelopmentAutomationTests ||',
  );
  expect(helper).toContain(
    'target.Configuration != UnrealTargetConfiguration.Test && target.Configuration != UnrealTargetConfiguration.Shipping',
  );
  expect(helper).toContain('rule.TryGetBoolField("withDevAutomationTests", out var tests) && tests != devTests');
  expect(helper).not.toContain('target.WithAutomationTests');
});

it('fails before generation when a runtime attempts to load a linked child library dynamically', () => {
  const nodes = {
    child: runtime('child', { publicDependencyModuleNames: ['Json'] }),
    parent: runtime('parent', { privateShards: ['child'], dynamicallyLoadedModuleNames: ['JSON'] }, { child: 'child' }),
  };
  expect(() => shardGraph([{ directory: root, shards: { parent: 'parent' } }], nodes)).toThrow(
    /parent.*dynamically load.*JSON/,
  );
});

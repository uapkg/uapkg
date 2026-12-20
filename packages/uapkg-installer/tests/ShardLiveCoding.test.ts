import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { renderVendorShardBindings, writeShardBindings } from '../src/shards/ShardBindings.ts';
import { runtimeKey, runtimeName, token } from '../src/shards/ShardCpp.ts';
import { shardRules } from '../src/shards/ShardRules.ts';
import { editorImageVersions } from '../src/shards/ShardLiveCoding.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

it('allocates stable two-part PE versions and resolves equal prefixes across wraparound', () => {
  const ids = Array.from({ length: 100 }, (_, i) => '7fffffff' + i.toString(16).padStart(8, '0'));
  const initial = editorImageVersions(new Set(ids));
  expect(initial.get(ids[0])).toBe('65535.65535');
  expect(initial.get(ids[1])).toBe('32768.0');
  expect(new Set(initial.values()).size).toBe(ids.length);
  expect(editorImageVersions(new Set([...ids].reverse()))).toEqual(initial);
  const more = editorImageVersions(new Set(['123456789abcdef0', ...ids]));
  for (const [id, version] of initial) expect(more.get(id)).toBe(version);
});

it('assigns one version per runtime including callbacks and preserves timestamps on unchanged sync', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-image-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { consumers, nodes } = await shardProbe(root);
  nodes.v1.shardType = nodes.v2.shardType = 'runtime';
  nodes.v1.local = 'Lib/counter';
  await put(join(nodes.v1.directory, 'src/lifecycle.cpp'), 'namespace UAPKG_RUNTIME { void Startup() {} }\n');
  const render = () => renderVendorShardBindings(root, consumers, nodes);
  const publish = () => writeShardBindings(root, consumers, nodes, false);
  const keys = ['v1', 'v2'].map((id) => runtimeKey(token(id), nodes[id]));
  const versions = editorImageVersions(new Set(keys));
  const paths = keys.map((key) => {
    const name = runtimeName(key);
    return 'Source/UapkgShardRuntime/' + name + '/Private/' + name + '.cpp';
  });
  const initial = await render();
  expect(Object.values(initial).filter((body) => body.includes('/VERSION:'))).toHaveLength(2);
  const versionsOf = async () => {
    const files = await render();
    return paths.map((path) => files[path].match(/\/VERSION:(\d+\.\d+)/)?.[1]);
  };
  const expected = keys.map((key) => versions.get(key));
  expect(await versionsOf()).toEqual(expected);
  await publish();
  const timestamps = () =>
    Promise.all(paths.map(async (path) => (await stat(join(root, path), { bigint: true })).mtimeNs));
  const before = await timestamps();
  await publish();
  expect(await timestamps()).toEqual(before);
  for (const [index, path] of paths.entries()) {
    const source = await readFile(join(root, path), 'utf8');
    expect(source).toContain('/VERSION:' + expected[index]);
    expect(source).toContain('defined(UAPKG_SET_EDITOR_IMAGE_VERSION)');
    expect(source).toContain('WITH_LIVE_CODING && !IS_MONOLITHIC');
  }

  // A different parent, an embedded child and a second consumer of the same
  // runtime do not enter its identity. Neither does changing traversal order.
  consumers.reverse();
  consumers.push({ directory: join(root, 'NewConsumer'), shards: { counter: 'v1' } });
  nodes.v1.shards = { 'via-modern': 'via-modern' };
  nodes.v1.build = { privateShards: ['via-modern'] };
  expect(await versionsOf()).toEqual(expected);
});

it('guards linker settings and checks actual DLLs in the runtime bootstrap only', () => {
  const build = 'Source/UapkgShardRules.Build.cs';
  expect(shardRules()[build]).not.toContain('ConfigureLiveCoding');
  for (const mode of ['ordinary', 'callbacks'] as const) {
    const files = shardRules(undefined, false, mode);
    const rules = files[build];
    expect(rules).toContain('ConfigureLiveCoding(owner, false)');
    expect(rules).toContain('ConfigureLiveCoding(owner, true)');
    expect(rules).toContain('target.Platform != UnrealTargetPlatform.Win64');
    expect(rules).toContain('target.Type != TargetType.Editor');
    expect(rules).toContain('!windows.Compiler.IsMSVC()');
    expect(rules).toContain('windows.bAllowRadLinker');
    expect(rules).toContain('windows.ModuleDefinitionFile');
    expect(rules).toContain('target.AdditionalLinkerArguments');
    expect(rules).toContain('windows.AdditionalLinkerOptions');
    expect(rules).toContain('(?:version|def):|@');
    expect(rules).toContain('Live Coding DLL collision protection is disabled');
    const cpp = files['Source/Private/UapkgShardRules.cpp'];
    expect(cpp).toContain('CheckLiveCodingImage(Name)');
    expect(cpp).toContain('FMemory::Memcmp');
    expect(cpp).toContain('Current.Size != Previous.Size');
    expect(cpp).toContain('File->Serialize(&Key.Header');
    expect(cpp).toContain('Live Coding DLL identity collision');
  }
});

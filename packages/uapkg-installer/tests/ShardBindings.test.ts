import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { writeShardBindings } from '../src/shards/ShardBindings.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-bindings-'));
  roots.push(root);
  const workspace = join(root, 'game');
  const state = join(workspace, '.uapkg/state/shards');
  const helper = join(workspace, 'Plugins/uapkg/UapkgShardRules');
  const { consumers, nodes } = await shardProbe(workspace);
  const install = () => writeShardBindings(workspace, consumers, nodes);
  const clean = () => writeShardBindings(workspace, [], {});
  return { root, workspace, state, helper, consumers, nodes, install, clean };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('generates module-private sources, scopes nested aliases, and shares a diamond node', async () => {
  const { workspace, state, helper, install, clean, nodes, consumers, root } = await fixture();
  const external = join(root, 'external');
  await put(join(external, 'MyModule.Build.cs'), 'unchanged');
  consumers.push(
    { directory: workspace, shards: { counter: 'v1' } },
    { directory: external, shards: { counter: 'v2' } },
  );
  await install();
  const map = join(state, 'bindings.json');
  const contents = await readFile(map, 'utf8');
  const { consumers: entries } = JSON.parse(contents);
  expect(contents).toBe(JSON.stringify({ consumers: entries }, null, 2) + '\n');
  const [inventory, crafting, serialization, project, local] = entries;
  const [v1] = serialization.shards.counter;
  const [v2] = inventory.shards.counter;
  expect(v1).not.toEqual(v2);
  expect(project).toEqual({ directory: '.', shards: { counter: [v1] } });
  expect(local).toEqual({ directory: '../external', shards: { counter: [v2] } });
  expect(crafting.shards.counter).toEqual([v2]);
  const [legacy, old] = inventory.shards['@scope/legacy'];
  const [modern, current] = inventory.shards['via-modern'];
  expect([old, current]).toEqual([v1, v2]);
  expect(await readFile(join(state, legacy, 'include/uapkg/@scope/legacy.h'), 'utf8')).toContain(
    'namespace scope_legacy',
  );
  expect(await readFile(join(state, modern, 'binding.h'), 'utf8')).toContain(
    'namespace counter = ::UAPKG_SHARD_NS_' + v2,
  );
  const sources = await readdir(join(state, v2, 'src'));
  expect(sources).toHaveLength(2);
  for (const file of sources) {
    expect(file).toMatch(/\.cxx$/);
    const wrapper = await readFile(join(state, v2, 'src', file), 'utf8');
    expect(wrapper).toContain('#define UAPKG_SHARD_NAMESPACE UAPKG_SHARD_NS_' + v2);
    expect(wrapper).toContain('#pragma pop_macro("UAPKG_SHARD_NAMESPACE")');
  }
  const timestamp = (await lstat(map)).mtimeMs;
  await install();
  expect((await lstat(map)).mtimeMs).toBe(timestamp);
  consumers.splice(0, consumers.length, { directory: workspace, shards: { counter: 'v1' } });
  await install();
  await expect(lstat(join(state, v2))).rejects.toMatchObject({ code: 'ENOENT' });
  await clean();
  await clean();
  for (const path of [state, helper]) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(external)).toEqual(['MyModule.Build.cs']);
  expect(await readFile(join(external, 'MyModule.Build.cs'), 'utf8')).toBe('unchanged');
  expect(await readdir(nodes.v2.directory)).toContain('include');
});

it('rejects unowned rules plugins and preserves modifications during refresh and cleanup', async () => {
  const { helper, state, install, clean } = await fixture();
  const custom = join(helper, 'user.cpp');
  await put(custom, 'user');
  await expect(install()).rejects.toThrow('unowned');
  await clean();
  expect(await readFile(custom, 'utf8')).toBe('user');
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('preflights both generated trees before deleting even one file', async () => {
  const { helper, state, install, clean } = await fixture();
  await install();
  const map = join(state, 'bindings.json');
  await put(map, 'changed');
  await expect(install()).rejects.toThrow('modified');
  await expect(clean()).rejects.toThrow('modified');
  expect(await readFile(map, 'utf8')).toBe('changed');
  expect(await readdir(helper)).toContain('UapkgShardRules.uplugin');
});

it.each(['helper', 'state', 'source'])('rejects a directory link in the %s', async (place) => {
  const { root, workspace, nodes, helper, install } = await fixture();
  const outside = join(root, 'outside');
  await mkdir(outside);
  const link = { helper, state: join(workspace, '.uapkg'), source: join(nodes.v2.directory, 'src/link') }[place]!;
  await symlink(outside, link, 'junction');
  await expect(install()).rejects.toThrow(/link/i);
  expect(await readdir(outside)).toEqual([]);
});

it('rejects ambiguous C++ namespaces, incomplete graphs and cycles before generation', async () => {
  const { helper, nodes, install, consumers } = await fixture();
  nodes.v1.shards = { counter: 'v1' };
  await expect(install()).rejects.toThrow('Circular');
  nodes.v1.shards = { counter: 'missing' };
  await expect(install()).rejects.toThrow('Missing shard binding');
  nodes.v1.shards = {};
  consumers[0].shards['scope-legacy'] = 'conflict';
  await expect(install()).rejects.toThrow('namespace');
  await expect(lstat(helper)).rejects.toMatchObject({ code: 'ENOENT' });
});

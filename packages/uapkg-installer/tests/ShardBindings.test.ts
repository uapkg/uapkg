import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import {
  renderVendorShardBindings,
  verifyVendorShardBindings,
  writeShardBindings,
} from '../src/shards/ShardBindings.ts';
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

async function describeProject({ workspace, consumers }: Awaited<ReturnType<typeof fixture>>) {
  await put(join(workspace, 'Game.uproject'), '{}');
  for (const { directory } of consumers) await mkdir(directory, { recursive: true });
  await put(join(consumers[0].directory, 'Inventory.uplugin'), '{"Modules":[{"Name":"Inventory"}]}');
}

it('renders identical vendor output in different checkouts independent of index settings and consumer order', async () => {
  const original = await fixture();
  const { workspace, consumers, nodes } = original;
  const clone = await fixture();
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  expect(await renderVendorShardBindings(clone.workspace, clone.consumers.reverse(), clone.nodes)).toEqual(files);
  expect(Object.keys(files).filter((name) => name.endsWith('.uapkg-generated'))).toHaveLength(2);
  expect(Object.keys(files).some((name) => name.includes('\\'))).toBe(false);
  for (const content of Object.values(files)) {
    expect(content).not.toContain(workspace);
    expect(content).not.toContain(workspace.replaceAll('\\', '/'));
  }
  await expect(lstat(join(workspace, '.uapkg'))).rejects.toMatchObject({ code: 'ENOENT' });
  await describeProject(original);
  const lookup = join(workspace, '.uapkg/state/shard-index/views.json');
  for (const indexing of [true, false, true]) {
    const warnings: string[] = [];
    await writeShardBindings(workspace, consumers, nodes, indexing, (message) => warnings.push(message), true);
    expect(warnings).toEqual([]);
    for (const [path, contents] of Object.entries(files))
      expect(await readFile(join(workspace, path), 'utf8')).toBe(contents);
    if (indexing) {
      const { graph, project, views } = JSON.parse(await readFile(lookup, 'utf8'));
      expect(project).toBe(workspace);
      expect(views.Inventory.name).toMatch(/^UapkgIndex_/);
      const rules = files['Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs'];
      expect(rules).toContain(graph);
      expect(rules).not.toContain(views.Inventory.name);
    } else await expect(lstat(lookup)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('verifies a clean checkout without writing any state, then recreates only the local index on request', async () => {
  const clone = await fixture();
  const { workspace, consumers, nodes, helper } = clone;
  await describeProject(clone);
  const state = join(workspace, '.uapkg/state');
  const map = join(workspace, '.uapkg/bindings/shards/bindings.json');
  const rules = join(helper, 'Source/UapkgShardRules.Build.cs');
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  for (const [name, contents] of Object.entries(files)) await put(join(workspace, name), contents);
  const identity = () => Promise.all([map, rules].map(async (file) => (await lstat(file, { bigint: true })).mtimeNs));
  const before = await identity();
  const { index, files: checked } = await verifyVendorShardBindings(workspace, consumers, nodes);
  expect(checked).toEqual(Object.keys(files).sort());
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
  const warnings: string[] = [];
  await index(true, (message) => warnings.push(message));
  expect(warnings).toEqual([]);
  expect(await realpath(join(workspace, 'Source/UapkgIndex'))).toBe(await realpath(join(state, 'UapkgIndex')));
  await expect(lstat(join(state, 'shards'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await identity()).toEqual(before);
  await index(false);
  await expect(lstat(join(workspace, 'Source/UapkgIndex'))).rejects.toMatchObject({ code: 'ENOENT' });
  await put(rules, 'user edit');
  await expect(verifyVendorShardBindings(workspace, consumers, nodes)).rejects.toThrow('UapkgShardRules.Build.cs');
  expect(await readFile(rules, 'utf8')).toBe('user edit');
});

it('switches locations only after both binding trees and helper pass ownership checks', async () => {
  const { workspace, consumers, nodes, state, helper, install, clean } = await fixture();
  const vendor = () => writeShardBindings(workspace, consumers, nodes, false, undefined, true);
  const portable = join(workspace, '.uapkg/bindings/shards');
  const rules = () => readFile(join(helper, 'Source/UapkgShardRules.Build.cs'), 'utf8');
  await install();
  await vendor();
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
  const portableRules = await rules();
  expect(portableRules).toContain('"bindings", "shards"');
  await install();
  await expect(lstat(portable)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await rules()).toContain('"state", "shards"');
  await vendor();
  const map = join(portable, 'bindings.json');
  await put(map, 'user edit');
  await expect(install()).rejects.toThrow('modified');
  await expect(clean()).rejects.toThrow('modified');
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(map, 'utf8')).toBe('user edit');
  expect(await rules()).toBe(portableRules);
});

it('disables a modified local index without changing portable files or deleting the edited lookup', async () => {
  const project = await fixture();
  await describeProject(project);
  const { workspace, consumers, nodes } = project;
  await writeShardBindings(workspace, consumers, nodes, true, undefined, true);
  const lookup = join(workspace, '.uapkg/state/shard-index/views.json');
  const source = join(workspace, 'Source/UapkgIndex');
  expect((await lstat(source)).isSymbolicLink()).toBe(true);
  await put(lookup, 'user edit');
  const warnings: string[] = [];
  const { index, files } = await verifyVendorShardBindings(workspace, consumers, nodes);
  await index(true, (message) => warnings.push(message));
  expect(warnings).toEqual([expect.stringContaining('Using native bindings')]);
  await expect(lstat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(lookup, 'utf8')).toBe('user edit');
  expect((await verifyVendorShardBindings(workspace, consumers, nodes)).files).toEqual(files);
});

it('rejects external sources and redirected portable output without writing into the destination', async () => {
  const { root, workspace, nodes, consumers } = await fixture();
  const outside = join(root, 'external');
  await mkdir(outside);
  await expect(
    renderVendorShardBindings(workspace, [{ directory: outside, shards: { counter: 'v2' } }], nodes),
  ).rejects.toThrow('external');
  await mkdir(join(workspace, '.uapkg'));
  await symlink(outside, join(workspace, '.uapkg/bindings'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(verifyVendorShardBindings(workspace, consumers, nodes)).rejects.toThrow(/link/i);
  await expect(writeShardBindings(workspace, consumers, nodes, true, undefined, true)).rejects.toThrow(/link/i);
  expect(await readdir(outside)).toEqual([]);
});

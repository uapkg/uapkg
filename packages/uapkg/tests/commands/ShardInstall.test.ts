import { expectPluginMount } from './fixtures/pluginMount.ts';
import { mkdir, mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string, game: string;
const project = { kind: 'project', name: 'game', version: '1.0.0' };
const read = async (path: string) => JSON.parse(await readFile(join(game, path), 'utf8'));
async function pkg(folder: string, name: string, shards: Record<string, string> = {}, version = '1.0.0') {
  const path = join(root, folder);
  await mkdir(join(path, 'include'), { recursive: true });
  await writeFile(
    join(path, 'include', 'shard.h'),
    '#pragma once\nnamespace UAPKG_EMBEDDED { inline int Version(){return ' + version[0] + ';} }\n',
  );
  await writeFile(
    join(path, 'uapkg.json'),
    JSON.stringify({
      name,
      kind: 'shard',
      shardType: 'embedded',
      version,
      dependencies: shards,
      ...(Object.keys(shards).length && { build: { privateShards: Object.keys(shards) } }),
    }),
  );
}
it('keeps public shard dependencies available to downstream consumers', async () => {
  await pkg('tools', 'tools');
  await pkg('library', 'library');
  const author = join(root, 'library');
  await fixtureCli(author, ['add', '../tools', '--public']);
  const lib = JSON.parse(await readFile(join(author, 'uapkg.json'), 'utf8'));
  expect(lib.dependencies).toEqual({ tools: 'local:../tools' });
  expect(lib.build).toEqual({ publicShards: ['tools'] });
  expect(JSON.parse(await readFile(join(author, 'uapkg.lock'), 'utf8')).rootShards.tools).toBeTruthy();
  await fixtureCli(author, ['install', '--frozen']);
  await fixtureCli(game, ['add', '../library']);
  const lock = await read('uapkg.lock');
  expect(Object.keys(lock.shards)).toHaveLength(2);
  expect(lock.shards[lock.rootShards.library].shards.tools).toBeTruthy();
  await fixtureCli(game, ['install', '--frozen']);
  await fixtureCli(author, ['remove', 'tools']);
  const clean = JSON.parse(await readFile(join(author, 'uapkg.json'), 'utf8'));
  expect(clean.dependencies).toBeUndefined();
  expect(clean.build).toBeUndefined();
});

it('handles shards in project bindings, reports, updates and removal', async () => {
  await pkg('tools', 'tools');
  await fixtureCli(game, ['add', '../tools']);
  expect((await read('uapkg.json')).dependencies).toEqual({ tools: 'local:../tools' });
  expect((await read('.uapkg/state/shards/bindings.json')).consumers[0].shards.tools).toBeTruthy();
  expect(await fixtureCli(game, ['list'])).not.toContain('not in lockfile');
  expect(JSON.parse(await fixtureCli(game, ['why', 'tools', '--json'])).data.paths).toHaveLength(1);
  await pkg('tools', 'tools', {}, '1.1.0');
  await fixtureCli(game, ['update', 'tools']);
  const lock = await read('uapkg.lock');
  expect(lock.shards[lock.rootShards.tools].version).toBe('1.1.0');
  await fixtureCli(game, ['install', '--frozen']);
  await fixtureCli(game, ['remove', 'tools']);
  expect(await read('uapkg.json')).toEqual(project);
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uapkg-shards-'));
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  game = join(root, 'game');
  await mkdir(game);
  await writeFile(join(game, 'uapkg.json'), JSON.stringify(project));
  await writeFile(join(game, 'Game.uproject'), '{}');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('infers local shard names, locks nested versions per edge, and keeps dry runs and checkouts clean', async () => {
  await pkg('v1', 'common');
  await pkg('v2', 'common', {}, '2.0.0');
  await pkg('pricing', 'pricing', { common: 'local:../v2' });
  await pkg('crafting', 'crafting', { common: 'local:../v1' });
  const preview = JSON.parse(await fixtureCli(game, ['add', '../pricing', '--dry-run', '--json']));
  expect(preview.data.shards).toHaveLength(2);
  expect(await read('uapkg.json')).toEqual(project);
  await expect(read('uapkg.lock')).rejects.toMatchObject({ code: 'ENOENT' });
  await fixtureCli(game, ['add', 'local:../pricing']);
  await fixtureCli(game, ['add', '../crafting']);
  await fixtureCli(game, ['add', '../v2']);
  const lock = await read('uapkg.lock');
  expect(lock.lockfileVersion).toBe(4);
  expect(Object.keys(lock.shards)).toHaveLength(4);
  expect(lock.shards[lock.rootShards.pricing].shards.common).toBe(lock.rootShards.common);
  expect(lock.shards[lock.rootShards.crafting].shards.common).not.toBe(lock.rootShards.common);
  expect(JSON.stringify(lock)).not.toContain(root.replaceAll('\\', '/'));
  const bindings = await read('.uapkg/state/shards/bindings.json');
  const direct = bindings.consumers[0].shards;
  expect(bindings.nodes[direct.pricing].dependencies).toEqual([direct.common]);
  const why = JSON.parse(await fixtureCli(game, ['why', 'common', '--json']));
  expect(why.data.paths).toHaveLength(3);
  expect(why.data).toMatchObject({ totalPaths: '3', truncated: false, foundAsRoot: true });
  const ids: string[] = why.data.paths.map(({ path }: { path: { id: string }[] }) => path.at(-1)!.id);
  expect(ids.filter((id) => id === lock.rootShards.common)).toHaveLength(2);
  expect(ids).toContain(lock.shards[lock.rootShards.crafting].shards.common);
  expect(JSON.parse(await fixtureCli(game, ['list', '--json'])).data.shards).toEqual(lock.shards);
  await writeFile(join(root, 'v2', 'include', 'shard.h'), '// edits\nnamespace UAPKG_EMBEDDED {}');
  await fixtureCli(game, ['install', '--frozen']);
  await pkg('v1', 'common', {}, '1.1.0');
  await fixtureCli(game, ['install', '--frozen'], 1);
  await fixtureCli(game, ['update', 'crafting']);
  await fixtureCli(game, ['install', '--frozen']);
  await fixtureCli(game, ['remove', 'common', '--dry-run']);
  expect((await read('uapkg.json')).dependencies.common).toBe('local:../v2');
  for (const name of ['crafting', 'pricing', 'common']) await fixtureCli(game, ['remove', name]);
  expect((await read('uapkg.lock')).shards).toBeUndefined();
  await expect(read('.uapkg/state/shards/bindings.json')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(root, 'v2', 'include', 'shard.h'), 'utf8')).toContain('edits');
});

it.each(['dependencies', 'peerDependencies'])('reports the local checkout for incompatible %s', async (bucket) => {
  const dependencies = { inventory: 'local:Plugins/Inventory', tools: 'local:../Tools' };
  await writeFile(join(game, 'uapkg.json'), JSON.stringify({ ...project, dependencies }));
  const inventory = join(game, 'Plugins/Inventory');
  const tools = join(root, 'Tools');
  for (const path of [inventory, tools]) await mkdir(path, { recursive: true });
  await writeFile(join(inventory, 'Inventory.uplugin'), '{}');
  await writeFile(
    join(inventory, 'uapkg.json'),
    JSON.stringify({
      kind: 'plugin',
      name: 'inventory',
      version: '1.0.0',
      [bucket]: { tools: '^1.0.0' },
    }),
  );
  await writeFile(join(tools, 'Tools.uplugin'), '{}');
  await writeFile(join(tools, 'uapkg.json'), JSON.stringify({ kind: 'plugin', name: 'tools', version: '4.0.0' }));
  const { diagnostics } = JSON.parse(await fixtureCli(game, ['install', '--json'], 1));
  expect(diagnostics).toMatchObject([
    {
      code: 'LOCAL_VERSION_CONFLICT',
      data: { packageName: 'tools', path: '../Tools', version: '4.0.0', ranges: ['^1.0.0'] },
    },
  ]);
  expect(diagnostics[0].message).toContain('../Tools');
  expect(JSON.stringify(diagnostics)).not.toMatch(/registry/i);
  await expect(read('uapkg.lock')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('follows local plugin peers and sibling shard checkouts', async () => {
  await pkg('common', 'common');
  const inventory = join(game, 'Plugins', 'Inventory');
  const tools = join(root, 'Tools');
  for (const path of [inventory, tools]) await mkdir(path, { recursive: true });
  const plugin = {
    kind: 'plugin',
    name: 'inventory',
    version: '1.0.0',
    dependencies: { common: 'local:../../../common' },
    peerDependencies: { tools: 'local:../../../Tools' },
  };
  await writeFile(join(inventory, 'uapkg.json'), JSON.stringify(plugin));
  await writeFile(join(inventory, 'Inventory.uplugin'), '{}');
  await writeFile(join(tools, 'uapkg.json'), JSON.stringify({ kind: 'plugin', name: 'tools', version: '2.0.0' }));
  await writeFile(join(tools, 'Tools.uplugin'), '{}');
  await fixtureCli(game, ['add', './Plugins/Inventory']);
  expect((await read('uapkg.json')).dependencies.inventory).toBe('local:./Plugins/Inventory');
  const lock = await read('uapkg.lock');
  expect(lock.packages.inventory.dependencies.tools).toBe('2.0.0');
  expect(lock.packages.tools.local).toBe('../Tools');
  expect(lock.packages.inventory.shards.common).toBeTruthy();
  expect((await read('.uapkg/state/shards/bindings.json')).consumers[0].directory).toBe('Plugins/Inventory');
  await expect(realpath(join(game, 'Plugins/uapkg/inventory'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expectPluginMount(join(game, 'Plugins/uapkg/tools'), tools, 'local');
  await fixtureCli(game, ['install', '--frozen']);
  await fixtureCli(game, ['remove', 'inventory']);
  expect(await read('Plugins/Inventory/uapkg.json')).toEqual(plugin);
  expect(await readFile(join(tools, 'Tools.uplugin'), 'utf8')).toBe('{}');
  await expect(realpath(join(game, 'Plugins/uapkg/tools'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects cycles before writing generated files or dependency declarations', async () => {
  await pkg('first', 'first', { second: 'local:../second' });
  await pkg('second', 'second', { first: 'local:../first' });
  expect(await fixtureCli(game, ['add', '../first', '--json'], 1)).toContain('Circular shard dependency');
  await expect(read('.uapkg/state/shards/bindings.json')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await read('uapkg.json')).toEqual(project);
});

it('initializes shards and disallows plugin dependencies on a shard', async () => {
  const author = join(root, 'author');
  await mkdir(author);
  await fixtureCli(author, ['init', '--kind', 'shard', '--shard-type', 'embedded', '--name', 'my-shard']);
  expect(JSON.parse(await readFile(join(author, 'uapkg.json'), 'utf8'))).toMatchObject({
    kind: 'shard',
    shardType: 'embedded',
    name: 'my-shard',
  });
  const plugin = join(root, 'mesh');
  await mkdir(plugin);
  await writeFile(join(plugin, 'uapkg.json'), JSON.stringify({ name: 'mesh', version: '1.0.0', kind: 'plugin' }));
  expect(await fixtureCli(author, ['add', '../mesh', '--json'], 1)).toContain(
    'A shard can depend only on other shards',
  );
});

it('requires an explicit type only for shards and writes it on initialization', async () => {
  const author = join(root, 'author');
  await mkdir(author);
  const file = join(author, 'uapkg.json');
  const missing = await fixtureCli(author, ['init', '--kind', 'shard', '--name', 'api'], 1);
  expect(missing).toContain('--shard-type embedded');
  expect(missing).toContain('--shard-type runtime');
  for (const kind of ['project', 'plugin']) {
    expect(await fixtureCli(author, ['init', '--kind', kind, '--shard-type', 'runtime', '--name', 'api'], 1)).toContain(
      'only valid with --kind shard',
    );
  }
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await fixtureCli(author, ['init', '--kind', 'shard', '--shard-type', 'runtime', '--name', 'api']);
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ kind: 'shard', shardType: 'runtime', name: 'api' });
});

it.each(['runtime', 'embedded'])(
  'manages default, public and conditional dependencies for %s authors',
  async (shardType) => {
    const file = join(game, 'uapkg.json');
    await pkg('other', '@acme/common');
    const target = join(root, 'other');
    await writeFile(
      join(target, 'uapkg.json'),
      JSON.stringify({ name: '@acme/common', kind: 'shard', shardType: 'runtime', version: '1.0.0' }),
    );
    await mkdir(join(target, 'src'));
    await writeFile(join(target, 'src/Impl.cpp'), '// implementation');
    await writeFile(join(target, 'include/shard.h'), '#pragma once\nnamespace UAPKG_RUNTIME {}');
    expect(await fixtureCli(game, ['add', '../other', '--public', '--json'], 1)).toContain('--public');
    await writeFile(file, JSON.stringify({ ...project, kind: 'shard', shardType }));
    await fixtureCli(game, ['add', '../other']);
    expect((await read('uapkg.json')).build).toEqual({ privateShards: ['@acme/common'] });
    await fixtureCli(game, ['add', '--public', '../other']);
    const manifest = await read('uapkg.json');
    expect(manifest.build).toEqual({ publicShards: ['@acme/common'] });
    const conditions = [
      { withEditor: true, publicShards: ['@acme/common'] },
      { withEditor: false, privateShards: ['@acme/common'], privateDependencyModuleNames: ['Json'] },
    ];
    await writeFile(file, JSON.stringify({ ...manifest, build: { conditions } }));
    await fixtureCli(game, ['add', '../other']);
    expect((await read('uapkg.json')).build.conditions).toEqual(conditions);
    await fixtureCli(game, ['add', '--public', '../other']);
    expect((await read('uapkg.json')).build.conditions).toEqual([
      conditions[0],
      { withEditor: false, publicShards: ['@acme/common'], privateDependencyModuleNames: ['Json'] },
    ]);

    await fixtureCli(game, ['remove', '@acme/common']);
    const after = await read('uapkg.json');
    expect(after.dependencies).toBeUndefined();
    expect(after.build).toEqual({ conditions: [{ withEditor: false, privateDependencyModuleNames: ['Json'] }] });
  },
);

it('lists the nearest manifest without inheriting a project opt-in or depending on an install', async () => {
  await writeFile(
    join(game, 'uapkg.json'),
    JSON.stringify({ ...project, experimental: { runtimeShardReflection: true } }),
  );
  const dir = join(game, 'Plugins/Tools');
  await mkdir(join(dir, 'Source'), { recursive: true });
  await writeFile(join(dir, 'uapkg.json'), JSON.stringify({ ...project, name: 'tools', kind: 'plugin' }));
  const list = async (cwd: string) => JSON.parse(await fixtureCli(cwd, ['experimental', 'list', '--json'])).data;
  expect((await list(game)).experiments[0]).toMatchObject({
    id: 'runtimeShardReflection',
    enabled: true,
    defaultEnabled: false,
    propagation: 'dependency-chain',
  });
  expect((await list(join(dir, 'Source'))).experiments[0].enabled).toBe(false);
  expect((await list(root)).manifest).toBeNull();
  expect(await fixtureCli(game, ['experimental', 'list'])).toContain('not recommended for production');
});

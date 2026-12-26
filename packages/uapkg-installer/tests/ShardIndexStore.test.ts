import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { entryIdentity } from '../src/core/LocalPluginCheckout.ts';
import { writeShardBindings } from '../src/shards/ShardBindings.ts';
import { canRecoverShardIndex } from '../src/shards/ShardIndexStore.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

const roots: string[] = [];
const linkType = process.platform === 'win32' ? 'junction' : 'dir';
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'uapkg-nav-')));
  roots.push(root);
  const game = join(root, 'My Game');
  const state = join(game, '.uapkg/state');
  const index = join(game, 'Source/UapkgIndex');
  const modules = join(state, 'UapkgIndex');
  const aliases = join(state, 'i');
  const helper = join(game, 'Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs');
  const rules = () => readFile(helper, 'utf8');
  const { nodes } = await shardProbe(game, join(root, 'external'));
  const consumers = [{ directory: game, shards: { counter: 'v2' } }];
  await put(join(game, 'MyGame.uproject'), JSON.stringify({ Modules: [{ Name: 'Game' }] }));
  const warnings: string[] = [];
  const install = (enabled = true) =>
    writeShardBindings(game, consumers, nodes, enabled, (message) => warnings.push(message));
  async function paths() {
    const [folder] = (await readdir(aliases)).filter((name) => !name.startsWith('.'));
    const [view] = (await readdir(modules)).filter((name) => !name.startsWith('.'));
    return { view: join(modules, view), alias: join(aliases, folder), link: join(aliases, folder, 's') };
  }
  return { root, game, index, modules, aliases, helper, state, rules, nodes, consumers, warnings, install, paths };
}

it('retains unchanged links, C++ edits and wrappers, then switches versions without editing checkouts', async () => {
  const { game, index, modules, aliases, helper, state, nodes, consumers, install, warnings, paths, rules } =
    await fixture();
  await put(join(game, '.gitignore'), '# developer rules');
  await install();
  expect(warnings).toEqual([]);
  expect(await realpath(index)).toBe(modules);
  const { link, view, alias } = await paths();
  expect(await realpath(link)).toBe(nodes.v2.directory);
  expect(await rules()).toContain('TryIndex');
  const stamp = () =>
    Promise.all(
      [index, link, view, alias, helper, join(alias, 'binding.h'), join(state, 'shards/bindings.json')].map(
        async (file) => {
          const stat = await lstat(file, { bigint: true });
          return [stat.ino, stat.mtimeNs];
        },
      ),
    );
  const original = await stamp();
  await put(join(link, 'src/Common.cpp'), '// Developer edit');
  await install();
  expect(await stamp()).toEqual(original);
  consumers[0].shards.counter = 'v1';
  await install();
  expect(await entryIdentity(view)).toBeUndefined();
  expect(await entryIdentity(alias)).toBeUndefined();
  expect(await realpath((await paths()).link)).toBe(nodes.v1.directory);
  await install(false);
  expect(await rules()).not.toContain('TryIndex');
  for (const path of [index, aliases, modules, join(state, 'shard-index-link.json')])
    expect(await entryIdentity(path)).toBeUndefined();
  await install();
  consumers.length = 0;
  await install();
  for (const path of [index, aliases, modules, helper, join(state, 'shards')])
    expect(await entryIdentity(path)).toBeUndefined();
  expect(await readFile(join(nodes.v2.directory, 'src/Common.cpp'), 'utf8')).toBe('// Developer edit');
  expect(await readFile(join(game, '.gitignore'), 'utf8')).toBe('# developer rules');
  expect(warnings).toEqual([]);
});

it('restores missing links and cleans up dangling aliases without accessing the old source', async () => {
  const { index, nodes, install, warnings, paths, consumers } = await fixture();
  await install();
  const { link } = await paths();
  await unlink(link);
  await unlink(index);
  await install();
  expect(await realpath(link)).toBe(nodes.v2.directory);
  expect((await lstat(index)).isSymbolicLink()).toBe(true);
  await rename(nodes.v2.directory, nodes.v2.directory + '-moved');
  consumers[0].shards.counter = 'v1';
  await install();
  expect(await entryIdentity(link)).toBeUndefined();
  expect(warnings).toEqual([]);
});

it('preserves unrelated state at the link receipt path even when the source entry is absent', async () => {
  const { state, index, install, warnings, rules } = await fixture();
  const file = join(state, 'shard-index-link.json');
  await put(file, '{"notes":"preserve"}');
  await install();
  expect(warnings).toHaveLength(1);
  expect(await readFile(file, 'utf8')).toBe('{"notes":"preserve"}');
  expect(await entryIdentity(index)).toBeUndefined();
  expect(await rules()).not.toContain('TryIndex');
});

it.each([true, false])(
  'recovers the original dangling index link after deleting state (enabled %s)',
  async (enabled) => {
    const { state, game, index, modules, install, warnings, paths, nodes } = await fixture();
    await install();
    const id = await entryIdentity(index);
    await rm(state, { recursive: true });
    expect(await canRecoverShardIndex(game)).toBe(true);
    expect(await entryIdentity(state)).toBeUndefined();
    await install(enabled);
    expect(await canRecoverShardIndex(game)).toBe(false);
    if (enabled) {
      expect(await entryIdentity(index)).toBe(id);
      expect(await realpath(index)).toBe(modules);
      expect(await realpath((await paths()).link)).toBe(nodes.v2.directory);
      expect(JSON.parse(await readFile(join(state, 'shard-index-link.json'), 'utf8')).identity).toBe(id);
    } else {
      expect(await entryIdentity(index)).toBeUndefined();
      expect(await entryIdentity(join(state, 'shard-index-link.json'))).toBeUndefined();
    }
    expect(warnings).toEqual([]);
  },
);

it('does not claim a foreign link or generated folder when its receipt is absent', async () => {
  const { state, game, index, modules, install, warnings, rules } = await fixture();
  await install();
  const id = await entryIdentity(index);
  await rm(state, { recursive: true });
  await put(join(modules, 'user.cpp'), 'user code');
  expect(await canRecoverShardIndex(game)).toBe(false);
  await install();
  expect(warnings).toHaveLength(1);
  expect(await rules()).not.toContain('TryIndex');
  expect(await entryIdentity(index)).toBe(id);
  expect(await entryIdentity(join(state, 'shard-index-link.json'))).toBeUndefined();
  expect(await readFile(join(modules, 'user.cpp'), 'utf8')).toBe('user code');
});

it.each(['directory', 'parent', 'redirect', 'same destination', 'state'])(
  'preserves an unowned %s and installs native bindings',
  async (kind) => {
    const { root, game, index, state, modules, install, warnings, rules } = await fixture();
    const external = join(root, 'unrelated');
    await put(join(external, 'mine'), 'preserve');
    if (kind === 'directory') await put(join(index, 'mine'), 'preserve');
    if (kind === 'parent') await symlink(external, join(game, 'Source'), linkType);
    if (kind === 'state') {
      await mkdir(state, { recursive: true });
      await symlink(external, modules, linkType);
    }
    if (kind === 'redirect' || kind === 'same destination') {
      await install();
      await rename(index, join(root, 'saved'));
      await symlink(kind === 'redirect' ? external : modules, index, linkType);
    }
    const path = kind === 'parent' ? join(game, 'Source') : kind === 'state' ? modules : index;
    const id = await entryIdentity(path);
    await install();
    expect(warnings).toHaveLength(1);
    expect(await rules()).not.toContain('TryIndex');
    expect(await readFile(join(state, 'shards/bindings.json'), 'utf8')).toContain('counter');
    await install(false);
    expect(await entryIdentity(path)).toBe(id);
    expect(await readdir(external)).toEqual(['mine']);
    if (kind === 'directory') expect(await readFile(join(index, 'mine'), 'utf8')).toBe('preserve');
  },
);

it('keeps the rules needed by a replaced link when removing the last shard, then retries cleanup', async () => {
  const { root, index, modules, install, warnings, consumers, helper, rules } = await fixture();
  await install();
  await rename(index, join(root, 'saved'));
  await symlink(modules, index, linkType);
  consumers.length = 0;
  await install();
  expect(warnings).toHaveLength(1);
  expect(await rules()).toContain('ConfigureIndex');
  expect(await realpath(index)).toBe(modules);
  await unlink(index);
  await install();
  expect(await entryIdentity(helper)).toBeUndefined();
  expect(await entryIdentity(modules)).toBeUndefined();
});

it.each(['redirect', 'binding', 'extra file', '__proto__', 'module'])(
  'detaches the owned entry on a modified %s without deleting user data',
  async (kind) => {
    const { root, index, install, warnings, rules, paths } = await fixture();
    await install();
    const { link, alias, view } = await paths();
    const file =
      kind === 'binding'
        ? join(alias, 'binding.h')
        : kind === 'module'
          ? join(view, 'mine')
          : kind === 'redirect'
            ? join(root, 'mine')
            : join(alias, kind);
    await put(file, 'preserve');
    if (kind === 'redirect') {
      await unlink(link);
      await symlink(root, link, linkType);
    }
    await install();
    expect(warnings).toHaveLength(1);
    expect(await entryIdentity(index)).toBeUndefined();
    expect(await rules()).not.toContain('TryIndex');
    await install(false);
    expect(await readFile(file, 'utf8')).toBe('preserve');
    if (kind === 'redirect') expect(await realpath(link)).toBe(root);
  },
);

it('keeps new IDE modules out of Unreal discovery until their native rules have committed', async () => {
  const { game, index, modules, aliases, helper, consumers, nodes, install } = await fixture();
  await expect(
    writeShardBindings(game, consumers, nodes, true, undefined, 'project', undefined, async () => {
      expect(await entryIdentity(helper)).toBeDefined();
      expect(await entryIdentity(index)).toBeUndefined();
      throw new Error('failed lock write');
    }),
  ).rejects.toThrow('failed lock write');
  for (const file of [index, modules, aliases, helper]) expect(await entryIdentity(file)).toBeUndefined();
  await install();
  expect(await realpath(index)).toBe(modules);
});

it('keeps installed native rules unchanged while the optional index remains unavailable', async () => {
  const { index, helper, install, rules, warnings } = await fixture();
  await put(join(index, 'mine.txt'), 'user files');
  await install();
  expect(await rules()).not.toContain('TryIndex');
  const original = await entryIdentity(helper);
  expect(original).toBeDefined();
  await install();
  expect(warnings).toHaveLength(2);
  expect(await entryIdentity(helper)).toBe(original);
  expect(await readFile(join(index, 'mine.txt'), 'utf8')).toBe('user files');
  await rename(index, index + '-saved');
  await install();
  expect(await rules()).toContain('TryIndex');
  expect(warnings).toHaveLength(2);
});

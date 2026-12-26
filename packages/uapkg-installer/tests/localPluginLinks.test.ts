import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { InstallPathSchema } from '@uapkg/common-schema';
import { LockfileSchema, ProjectManifestSchema } from '@uapkg/package-manifest-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { readIsolated, verifyIsolated } from '../src/core/IsolatedPlugin.ts';
import { observePluginLink } from '../src/core/ObservedPluginLink.ts';
import { LocalPluginLinks, preservedPluginName, withManagedPluginEntry } from '../src/core/LocalPluginLinks.ts';
import { PluginLinkVisibility } from '../src/core/PluginLinkVisibility.ts';
import { packageFiles } from '../src/core/ManagedPluginTree.ts';
import { VerifiedReleaseStore } from '../src/core/VerifiedReleaseStore.ts';
import { entryIdentity, pluginInstallPath } from '../src/core/LocalPluginCheckout.ts';
import { workspaceInstallPath } from '../src/core/WorkspaceInstallPath.ts';

vi.mock(import('node:fs/promises'), async (load) => {
  const fs = await load();
  return { ...fs, rename: vi.fn(fs.rename) };
});

async function mountedSource(path: string) {
  const mount = await readIsolated(path);
  if (!mount) return realpath(path);
  expect(mount.kind).toBe('link');
  await verifyIsolated(path, mount);
  expect(await realpath(path)).not.toBe(mount.source);
  return mount.source;
}

const links = new LocalPluginLinks();
const releases = new VerifiedReleaseStore();
const installPath = InstallPathSchema.parse('Plugins/Mesh');
const hash = 'sha256:' + 'a'.repeat(64);
const plugin = { name: 'mesh', kind: 'plugin', version: '1.2.0' };
const game = { kind: 'project', name: 'game', version: '1.0.0' };
const lockfile = LockfileSchema.parse({
  lockfileVersion: 1,
  packages: { mesh: { version: plugin.version, registry: 'default', integrity: hash } },
});
const entry = Object.values(lockfile.packages)[0]!;
let temp: string, workspace: string, checkout: string, installed: string, canonical: string;
const target = () => ({ workspace, name: 'mesh', installPath, lockfile });
const release = () => releases.release(workspace, 'mesh', entry, 'b'.repeat(64), installPath);
const save = async (local?: string) => {
  await writeFile(
    join(workspace, 'uapkg.json'),
    JSON.stringify({ ...game, ...(local ? { overrides: { mesh: { link: local } } } : {}) }),
  );
};
const restore = () =>
  links.unlink(
    target(),
    '../checkout',
    (use) => use(canonical, release()),
    () => save(),
  );

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'uapkg-game-link-'));
  workspace = join(temp, 'game');
  checkout = join(temp, 'checkout');
  canonical = join(temp, 'canonical');
  installed = join(workspace, installPath);
  for (const folder of [installed, checkout, canonical]) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'uapkg.json'), JSON.stringify(plugin));
    await writeFile(join(folder, 'Mesh.uplugin'), '{}');
  }
  await save();
  await releases.record(workspace, release(), await packageFiles(installed));
});
afterEach(async () => {
  vi.resetAllMocks();
  await rm(temp, { recursive: true, force: true });
});

it('suspends a clean patched activation, preserves checkout edits, and restores the prepared managed tree', async () => {
  await writeFile(join(canonical, 'Fix.cpp'), 'saved patch');
  await writeFile(join(installed, 'Fix.cpp'), 'saved patch');
  await releases.record(workspace, release(), await packageFiles(installed));
  expect((await links.link(target(), checkout, save)).local).toBe('../checkout');
  expect((await links.link(target(), checkout, save)).linked).toBe(true);
  const recorded = await realpath(checkout);
  await writeFile(join(checkout, 'working.cpp'), 'local edit');
  await links.link(target(), canonical, save);
  expect(await mountedSource(installed)).toBe(await realpath(canonical));
  expect(await readFile(join(checkout, 'working.cpp'), 'utf8')).toBe('local edit');
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8')).overrides.mesh.link).toBe('../canonical');
  await links.link(target(), checkout, save);
  expect(await mountedSource(installed)).toBe(recorded);
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8')).overrides.mesh.link).toBe('../checkout');
  expect(await workspaceInstallPath(workspace, installPath)).toBe(installed);
  await restore();
  expect(await readFile(join(checkout, 'working.cpp'), 'utf8')).toBe('local edit');
  expect(await readFile(join(installed, 'Fix.cpp'), 'utf8')).toBe('saved patch');
  expect(await releases.ownedFiles(workspace, 'mesh', installPath)).toEqual(await packageFiles(installed));
});

it('preserves a link after patch staging or manifest commit fails and restores a dangling owned link', async () => {
  await links.link(target(), checkout, save);
  await expect(
    links.unlink(
      target(),
      '../checkout',
      async () => {
        throw new Error('patch conflict');
      },
      () => save(),
    ),
  ).rejects.toThrow('patch conflict');
  await expect(
    links.unlink(
      target(),
      '../checkout',
      (use) => use(canonical, release()),
      async () => {
        throw new Error('manifest failure');
      },
    ),
  ).rejects.toThrow('manifest failure');
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  await rename(checkout, checkout + '-moved');
  await restore();
  expect(await readFile(join(checkout + '-moved', 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it('recovers an exact development link without rewriting it under a nested custom path', async () => {
  const moved = { ...target(), installPath: InstallPathSchema.parse('Plugins/Features/Dev/Mesh'), upstream: 'locked' };
  const path = join(workspace, moved.installPath);
  const state = join(workspace, '.uapkg/state');
  await links.link(target(), checkout, save);
  await links.link(moved, checkout, save);
  expect(await mountedSource(path)).toBe(await realpath(checkout));
  const id = await entryIdentity(path);
  await rm(state, { recursive: true });
  const automatic = { ...moved, automatic: true };
  const preview = await links.link(automatic, checkout, undefined, []);
  expect(preview.recoverIdentity).toBe(id);
  expect(await entryIdentity(state)).toBeUndefined();
  await links.link(automatic, checkout);
  expect(await entryIdentity(path)).toBe(id);
  expect(await links.retainedDescriptor(automatic, 'locked')).toBe('Mesh');
  expect((await links.inspect(automatic, checkout)).linked).toBe(true);
  await links.detach(moved, () => save());
  expect(await entryIdentity(path)).toBeUndefined();
  expect(await readFile(join(checkout, 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it.each(['redirect', 'same target'])('refuses automatic recovery of a replacement link (%s)', async (scenario) => {
  await links.link(target(), checkout, save);
  await rename(installed, join(temp, 'previous'));
  if (scenario === 'redirect') await rm(join(workspace, '.uapkg/state'), { recursive: true });
  await symlink(
    scenario === 'redirect' ? canonical : checkout,
    installed,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const id = await entryIdentity(installed);
  await expect(links.link({ ...target(), force: true, automatic: true }, checkout)).rejects.toThrow(
    /does not match|changed/,
  );
  expect(await entryIdentity(installed)).toBe(id);
  expect(await readFile(join(canonical, 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it('keeps forced backups independently ignored and readable after deleting generated state', async () => {
  await rename(installed, join(temp, 'old'));
  await mkdir(installed);
  await writeFile(join(installed, 'uapkg.json'), JSON.stringify({ ...plugin, name: 'different' }));
  await writeFile(join(installed, 'Other.uplugin'), '{}');
  const result = await links.link({ ...target(), force: true }, checkout, save);
  const path = result.preservedPaths[0]!;
  expect(path.startsWith('.uapkg/preserved/')).toBe(true);
  await rm(join(workspace, '.uapkg/state'), { recursive: true });
  expect(await readFile(join(workspace, '.uapkg/preserved/.gitignore'), 'utf8')).toBe('*\n');
  expect(await preservedPluginName(workspace, path)).toBe('different');
  const legacy = '.uapkg/state/preserved/' + basename(path);
  await mkdir(join(workspace, legacy), { recursive: true });
  await writeFile(join(workspace, legacy, 'uapkg.json'), JSON.stringify(plugin));
  expect(await preservedPluginName(workspace, legacy)).toBe('mesh');
  expect(await preservedPluginName(workspace, path)).toBe('different');
});

it('keeps the original link and both checkouts after an invalid switch or failed manifest commit', async () => {
  await links.link(target(), checkout, save);
  await writeFile(join(checkout, 'working.cpp'), 'old edits');
  await links.link(target(), checkout);
  await writeFile(join(canonical, 'working.cpp'), 'new edits');
  await rename(join(canonical, 'Mesh.uplugin'), join(canonical, 'Other.uplugin'));
  await expect(links.link(target(), canonical, save)).rejects.toThrow('Use the folder containing Mesh.uplugin');
  await rename(join(canonical, 'Other.uplugin'), join(canonical, 'Mesh.uplugin'));
  await expect(
    links.link(target(), canonical, async () => {
      throw new Error('manifest changed');
    }),
  ).rejects.toThrow('manifest changed');
  expect((await links.inspect(target(), checkout)).linked).toBe(true);
  expect(await readFile(join(installed, 'working.cpp'), 'utf8')).toBe('old edits');
  expect(await readFile(join(canonical, 'working.cpp'), 'utf8')).toBe('new edits');
  await links.link(target(), canonical, save);
  expect((await links.link(target(), canonical, save)).linked).toBe(true);
});

it('moves the link to a free install path and rolls a failed move back to its recorded location', async () => {
  await links.link(target(), checkout, save);
  const moved = { ...target(), installPath: InstallPathSchema.parse('Plugins/Other') };
  const dest = join(workspace, moved.installPath);
  await expect(
    links.link(moved, canonical, async () => {
      throw new Error('host file changed');
    }),
  ).rejects.toThrow('host file changed');
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  await expect(realpath(dest)).rejects.toMatchObject({ code: 'ENOENT' });
  await links.link(moved, canonical, save);
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await links.inspect(moved, canonical)).linked).toBe(true);
  expect(await mountedSource(dest)).toBe(await realpath(canonical));
});

it('unlinks using the recorded checkout with a stale link override and restores at the current install path', async () => {
  await links.link(target(), checkout, save);
  await save('../missing-checkout');
  const moved = { ...target(), installPath: InstallPathSchema.parse('Plugins/Other') };
  const dest = join(workspace, moved.installPath);
  const stage = (use: Parameters<Parameters<typeof links.unlink>[2]>[0]) => use(canonical, release());
  await mkdir(dest);
  await writeFile(join(dest, 'keep.txt'), 'unmanaged');
  await expect(links.unlink(moved, '../missing-checkout', stage, () => save())).rejects.toThrow(
    'Run "uapkg unlink mesh --force"',
  );
  await expect(links.link(moved, canonical, save)).rejects.toThrow('Run "uapkg link mesh ../canonical --force"');

  expect(await readFile(join(dest, 'keep.txt'), 'utf8')).toBe('unmanaged');
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  await rename(dest, join(temp, 'unmanaged'));
  await expect(
    links.unlink(moved, '../missing-checkout', stage, async () => {
      throw new Error('manifest changed');
    }),
  ).rejects.toThrow('manifest changed');
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  await expect(realpath(dest)).rejects.toMatchObject({ code: 'ENOENT' });
  await links.unlink(moved, '../missing-checkout', stage, () => save());
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(dest, 'Mesh.uplugin'), 'utf8')).toBe('{}');
  expect(await releases.ownedFiles(workspace, 'mesh', moved.installPath)).toEqual(await packageFiles(dest));
  expect(await readFile(join(checkout, 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it('unlinks a redirected junction without modifying either plugin folder', async () => {
  await links.link(target(), checkout, save);
  await rename(installed, join(temp, 'recorded-link'));
  await symlink(canonical, installed, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(checkout, 'work.cpp'), 'original');
  await writeFile(join(canonical, 'other.cpp'), 'other target');
  const moved = { ...target(), installPath: InstallPathSchema.parse('Plugins/Other') };
  const result = await links.unlink(
    moved,
    '../stale',
    (use) => use(canonical, release()),
    () => save(),
  );
  expect(result.preservedPaths).toEqual([]);
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(workspace, moved.installPath, 'Mesh.uplugin'), 'utf8')).toBe('{}');
  expect(await readFile(join(checkout, 'work.cpp'), 'utf8')).toBe('original');
  expect(await readFile(join(canonical, 'other.cpp'), 'utf8')).toBe('other target');
});

it('recovers an interrupted checkout switch after the manifest points at a new install path', async () => {
  await links.link(target(), checkout, save);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await vi.mocked(rename).withImplementation(
    async (...args) => {
      if (args[1] === installed) {
        await mkdir(installed);
        await writeFile(join(installed, 'keep.txt'), 'concurrent change');
      }
      return fs.rename(...args);
    },
    async () => {
      await expect(links.link(target(), canonical, save)).rejects.toThrow('uapkg link mesh ../canonical --force');
    },
  );
  expect(await readFile(join(installed, 'keep.txt'), 'utf8')).toBe('concurrent change');
  const preserved = join(temp, 'preserved');
  await rename(installed, preserved);
  const moved = { ...target(), installPath: InstallPathSchema.parse('Plugins/Other') };
  await links.link(moved, canonical, save);
  expect(await mountedSource(join(workspace, moved.installPath))).toBe(await realpath(canonical));
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(preserved, 'keep.txt'), 'utf8')).toBe('concurrent change');
});

it('preserves an unexpected replacement moved during rollback and resumes after it is set aside', async () => {
  await links.link(target(), checkout, save);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let discarded = '';
  await vi.mocked(rename).withImplementation(
    async (from, to) => {
      if (from === installed && basename(String(to)) === 'discard') {
        discarded = String(to);
        await fs.rename(installed, join(temp, 'moved-link'));
        await mkdir(installed);
        await writeFile(join(installed, 'keep.txt'), 'concurrent change');
      }
      return fs.rename(from, to);
    },
    async () => {
      await expect(
        links.link(target(), canonical, async () => {
          throw new Error('commit failed');
        }),
      ).rejects.toThrow('uapkg link mesh ../canonical --force');
    },
  );
  expect(await readFile(join(discarded, 'keep.txt'), 'utf8')).toBe('concurrent change');
  await rename(discarded, join(temp, 'saved-folder'));
  await links.link(target(), canonical, save);
  expect(await mountedSource(installed)).toBe(await realpath(canonical));
  expect(await readFile(join(temp, 'saved-folder', 'keep.txt'), 'utf8')).toBe('concurrent change');
});

it.each(['Plugins/Mesh', 'Plugins/Relocated'])(
  'recovers interrupted publication at %s without claiming an unconfirmed entry',
  async (path) => {
    const original = { ...target(), upstream: 'locked-release' };
    await links.link(original, checkout, save);
    const next = { ...original, installPath: InstallPathSchema.parse(path) };
    const destination = join(workspace, next.installPath);
    const state = join(workspace, '.uapkg', 'state', 'links', createHash('sha256').update('mesh').digest('hex'));
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const interrupted = new LocalPluginLinks();
    // Leave the durable state untouched at the equivalent of process exit.
    Object.defineProperty(interrupted, 'rollback', {
      value: async () => {
        throw new Error('interrupted');
      },
    });
    await vi.mocked(rename).withImplementation(
      async (...args) => {
        await fs.rename(...args);
        if (args[1] === destination) throw new Error('interrupted');
      },
      async () => {
        await expect(interrupted.link(next, canonical, save)).rejects.toThrow('interrupted');
      },
    );
    expect(JSON.parse(await readFile(join(state, 'switch', 'journal.json'), 'utf8')).incoming).toBe(
      await entryIdentity(destination),
    );
    await writeFile(join(destination, 'user.txt'), 'user bytes');
    const restarted = new LocalPluginLinks();
    if (path !== original.installPath) {
      await rename(destination, join(temp, 'genuine-link'));
      await writeFile(destination, 'unmanaged bytes');
      await expect(restarted.link(next, canonical, save)).rejects.toThrow('uapkg link mesh ../canonical --force');
    }
    const result = await restarted.link({ ...next, force: path !== original.installPath }, canonical, save);
    expect(result.preservedPaths).toHaveLength(1);
    const kept = join(workspace, result.preservedPaths[0]!);
    if (path === original.installPath) {
      expect(await readFile(join(kept, 'user.txt'), 'utf8')).toBe('user bytes');
    } else expect(await readFile(kept, 'utf8')).toBe('unmanaged bytes');
    expect(await mountedSource(destination)).toBe(await realpath(canonical));
    await expect(realpath(join(state, 'switch'))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('publishes a physical root and routes shared source edits through child links', async () => {
  await mkdir(join(checkout, 'Source'));
  await mkdir(join(checkout, 'Binaries/Win64'), { recursive: true });
  await writeFile(join(checkout, 'Binaries/Win64/UnrealEditor.modules'), 'stale');
  await links.link(target(), checkout, save);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  expect(await realpath(join(installed, 'Source'))).toBe(await realpath(join(checkout, 'Source')));
  expect(await entryIdentity(join(installed, 'Binaries/Win64/UnrealEditor.modules'))).toBeUndefined();
  await writeFile(join(installed, 'Source/User.cpp'), 'user change');
  expect(await readFile(join(checkout, 'Source/User.cpp'), 'utf8')).toBe('user change');
  expect(await observePluginLink(workspace, installPath, '../checkout')).toMatchObject({
    state: 'linked',
    actual: '../checkout',
  });
  const id = await entryIdentity(installed);
  await writeFile(join(checkout, 'Mesh.uplugin'), '{"Version": 2}');
  expect((await links.link(target(), checkout, undefined, [])).needsSync).toBe(true);
  expect(await observePluginLink(workspace, installPath, '../checkout')).toMatchObject({
    state: 'linked',
    needsSync: true,
  });
  expect(await readFile(join(installed, 'Mesh.uplugin'), 'utf8')).toBe('{}');
  await links.link(target(), checkout);
  expect(await entryIdentity(installed)).toBe(id);
  expect(await readFile(join(installed, 'Mesh.uplugin'), 'utf8')).toBe('{"Version": 2}');
  expect((await links.inspect(target(), checkout)).needsSync).toBe(false);
});

it('keeps unowned files and detaches the source link on unlink', async () => {
  await mkdir(join(checkout, 'Source'));
  await links.link(target(), checkout, save);
  await writeFile(join(installed, 'notes.txt'), 'keep me');
  const stage = (use: Parameters<Parameters<typeof links.unlink>[2]>[0]) => use(canonical, release());
  const preview: import('../src/core/LocalPluginLinks.ts').PluginSwitchEffect[] = [];
  await links.unlink(target(), '../checkout', stage, () => save(), preview);
  expect(preview.map((effect) => effect.action)).toEqual(['remove-link', 'preserve']);
  const { preservedPaths } = await links.unlink(target(), '../checkout', stage, () => save());
  expect(preservedPaths).toEqual([expect.stringContaining('.uapkg/preserved/')]);
  const kept = join(workspace, preservedPaths[0]!);
  expect(await entryIdentity(join(kept, 'Source'))).toBeUndefined();
  expect(await readFile(join(kept, 'notes.txt'), 'utf8')).toBe('keep me');
  expect(await entryIdentity(join(checkout, 'Source'))).toBeDefined();
});

it('refuses a replaced child even with force', async () => {
  await mkdir(join(checkout, 'Source'));
  await links.link(target(), checkout, save);
  const child = join(installed, 'Source');
  await unlink(child);
  await symlink(canonical, child, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(links.link({ ...target(), force: true }, checkout)).rejects.toThrow(/replaced|edited/);
  await expect(restore()).rejects.toThrow(/replaced|edited/);
  expect(await realpath(child)).toBe(await realpath(canonical));
});

it('rejects visible checkout and independent descriptors before a switch, even with force', async () => {
  const duplicate = join(workspace, 'Plugins/Extra/Other');
  await mkdir(duplicate, { recursive: true });
  await writeFile(join(duplicate, 'mESH.uplugin'), '{"Version":10}');
  await writeFile(
    join(workspace, 'Game.uproject'),
    JSON.stringify({ AdditionalPluginDirectories: ['../checkout', '../checkout', 'Plugins/Extra', 'Plugins'] }),
  );
  const original = await entryIdentity(installed);
  const expected = {
    diagnostic: {
      code: 'PLUGIN_LINK_DUPLICATE_VISIBLE',
      level: 'error',
      data: {
        packageName: 'mesh',
        descriptor: 'Mesh',
        checkout: '../checkout',
        installPath,
        conflicts: ['../checkout', 'Plugins/Extra/Other'],
      },
    },
  };
  await expect(links.link(target(), checkout, save, [])).rejects.toMatchObject(expected);
  await expect(links.link({ ...target(), force: true }, checkout, save)).rejects.toMatchObject(expected);
  expect(await entryIdentity(installed)).toBe(original);
  expect(await entryIdentity(join(workspace, '.uapkg/state/links'))).toBeUndefined();
  expect(await readFile(join(workspace, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(game));
});

it('limits traversal at descriptor and Content boundaries, follows additional roots and terminates cycles', async () => {
  const plugins = join(workspace, 'Plugins');
  const folder = join(plugins, 'Tools');
  const alias = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(folder);
  await symlink(plugins, join(folder, 'Back'), alias);
  await symlink(checkout, join(plugins, 'CoNtEnT'), alias);
  await symlink(checkout, join(folder, 'Hidden'), alias);
  await writeFile(join(folder, 'Other.uplugin'), '{}');
  await symlink(plugins, join(plugins, 'Cycle'), alias);
  await symlink(canonical, join(plugins, 'Broken'), alias);
  await rename(canonical, canonical + '-missing');
  await links.link(target(), checkout, save);
  await writeFile(
    join(workspace, 'Game.uproject'),
    JSON.stringify({ AdditionalPluginDirectories: ['Plugins/Tools/Hidden'] }),
  );
  await expect(links.inspect(target(), checkout)).rejects.toMatchObject({
    diagnostic: { data: { conflicts: ['Plugins/Tools/Hidden'] } },
  });
  await unlink(join(workspace, 'Game.uproject'));
  expect((await links.inspect(target(), checkout)).linked).toBe(true);
});

it('excludes a replaced destination without hiding another route to the same checkout', async () => {
  await links.link(target(), checkout, save);
  await rename(installed, join(temp, 'original-link'));
  const alias = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(checkout, installed, alias);
  await symlink(checkout, join(workspace, 'Plugins/ZManual'), alias);
  await expect(links.link(target(), checkout)).rejects.toMatchObject({
    diagnostic: { data: { conflicts: ['Plugins/ZManual'] } },
  });
  expect(await realpath(installed)).toBe(await realpath(checkout));
});

it('can restore a verified release when a search directory cannot be read', async () => {
  await links.link(target(), checkout, save);
  const visibility = new PluginLinkVisibility(workspace);
  vi.spyOn(visibility, 'check').mockRejectedValueOnce(new Error('EACCES reading Plugins/Other'));
  const restoring = new LocalPluginLinks(visibility);
  const result = await restoring.unlink(
    target(),
    '../checkout',
    (use) => use(canonical, release()),
    () => save(),
  );
  expect(result.warnings).toMatchObject([
    { code: 'PLUGIN_LINK_DISCOVERY_FAILED', level: 'warning', message: expect.stringContaining('Plugins/Other') },
  ]);
  expect(await readIsolated(installed)).toBeUndefined();
  expect(await releases.ownedFiles(workspace, 'mesh', installPath)).toEqual(await packageFiles(installed));
});

it('keeps a mount with a missing marker untouched even with force', async () => {
  await links.link(target(), checkout, save);
  const marker = join(installed, '.uapkg-mount.json');
  await unlink(marker);
  await writeFile(join(installed, 'notes.txt'), 'developer bytes');
  const current = await entryIdentity(installed);
  await expect(links.link({ ...target(), force: true }, checkout)).rejects.toThrow('Missing ownership marker');
  await expect(restore()).rejects.toThrow('Missing ownership marker');
  expect(await entryIdentity(installed)).toBe(current);
  expect(await readFile(join(installed, 'notes.txt'), 'utf8')).toBe('developer bytes');
});

it('preserves an edit to an isolated copy made while the old tree is parked', async () => {
  await mkdir(join(checkout, 'Source'));
  await links.link(target(), checkout, save);
  const prior = join(
    workspace,
    '.uapkg/state/links',
    createHash('sha256').update('mesh').digest('hex'),
    'switch',
    'previous',
  );
  const switched = await links.link(target(), canonical, async (local) => {
    await writeFile(join(prior, 'Mesh.uplugin'), 'late edit');
    await save(local);
  });
  const kept = join(workspace, switched.preservedPaths[0]!);
  expect(await readFile(join(kept, 'Mesh.uplugin'), 'utf8')).toBe('late edit');
  expect(await entryIdentity(join(kept, 'Source'))).toBeUndefined();
  expect(await readFile(join(checkout, 'Mesh.uplugin'), 'utf8')).toBe('{}');
  expect(await mountedSource(installed)).toBe(await realpath(canonical));
});

it('shows the patch selection for a new root file and allows linking after its patch was recorded', async () => {
  await writeFile(join(installed, 'local.cpp'), 'work');
  await expect(links.link(target(), checkout, save)).rejects.toThrow('uapkg patch update mesh --include local.cpp');
  await expect(links.link(target(), checkout, save)).rejects.toThrow('uapkg link mesh ../checkout --force');
  expect(await readFile(join(installed, 'local.cpp'), 'utf8')).toBe('work');
  await releases.record(workspace, release(), await packageFiles(installed));
  expect((await links.link(target(), checkout, save)).preservedPaths).toEqual([]);
});

it('uses the qualified override for retry commands, including after a link-only rule is removed', async () => {
  await writeFile(join(installed, 'local.cpp'), 'work');
  const qualified = LockfileSchema.parse({
    ...lockfile,
    packages: { mesh: { ...entry, override: 'mesh@^1' } },
  });
  await expect(links.link({ ...target(), lockfile: qualified }, checkout, save)).rejects.toThrow(
    'uapkg link "mesh@^1" ../checkout --force',
  );
  const afterRemoval = { ...target(), selector: 'mesh@>=1 <2' };
  await expect(
    links.unlink(
      afterRemoval,
      '../checkout',
      (use) => use(canonical, release()),
      () => save(),
    ),
  ).rejects.toThrow('uapkg unlink "mesh@>=1 <2" --force');
});

it('suggests the shortest patch command that captures the changed files', async () => {
  await writeFile(join(installed, 'asset.txt'), 'baseline');
  await releases.record(workspace, release(), await packageFiles(installed));
  await writeFile(join(installed, 'asset.txt'), 'edited');
  await expect(links.link(target(), checkout, save)).rejects.toThrow('Run "uapkg patch update mesh"');
  await mkdir(join(installed, 'Docs'));
  await writeFile(join(installed, 'Docs', 'my notes.txt'), 'notes');
  await writeFile(join(installed, 'Art.uasset'), Buffer.from([0, 1, 2]));
  const error = await links.link(target(), checkout, save).catch((err: Error) => err.message);
  expect(error).toContain('--include "Docs/my notes.txt"');
  expect(error).toContain('--include asset.txt');
  expect(error).toContain('--include Art.uasset');
  expect(error).toContain('--include-binary-changes');
});

it('keeps edited release binaries visible when build outputs occupy the same folder', async () => {
  const binaries = join(installed, 'Binaries');
  await mkdir(binaries);
  await writeFile(join(binaries, 'shipped.dll'), Buffer.from([0, 1]));
  await releases.record(workspace, release(), await packageFiles(installed));
  await writeFile(join(binaries, 'shipped.dll'), Buffer.from([0, 2]));
  await writeFile(join(binaries, 'compiled.dll'), Buffer.from([0, 3]));
  await writeFile(join(installed, 'note.txt'), 'keep');
  const error = await links.link(target(), checkout, save).catch((err: Error) => err.message);
  expect(error).toContain('--include Binaries/shipped.dll');
  expect(error).toContain('--include note.txt');
  expect(error).toContain('--include-binary-changes');
  expect(error).toContain('1 generated or editor file in Binaries/');
  expect(error).not.toContain('compiled.dll');
});

it('rolls back a partially applied project edit after interruption, keeping later user edits', async () => {
  await links.link(target(), checkout, save);
  const manifestPath = join(workspace, 'uapkg.json');
  const original = await readFile(manifestPath, 'utf8');
  const next = JSON.stringify({ ...game, overrides: { mesh: { link: '../canonical' } } });
  const state = join(
    workspace,
    '.uapkg',
    'state',
    'links',
    createHash('sha256').update('mesh').digest('hex'),
    'switch',
  );
  const edits = [
    { name: 'uapkg.json', expected: original, contents: next },
    { name: 'uapkg.lock', expected: 'old lock', contents: 'next lock' },
    { name: 'Game.uproject', expected: 'original', contents: 'updated' },
  ];
  await writeFile(join(workspace, 'uapkg.lock'), 'old lock');
  await writeFile(join(workspace, 'Game.uproject'), 'original');
  const interrupted = new LocalPluginLinks();
  Object.defineProperty(interrupted, 'rollback', {
    value: async () => {
      throw new Error('interrupted');
    },
  });
  await expect(
    interrupted.link(target(), canonical, async () => {
      await writeFile(join(state, 'game-edits.json'), JSON.stringify(edits));
      await writeFile(manifestPath, next);
      await writeFile(join(workspace, 'Game.uproject'), 'independent edit');
      throw new Error('interrupted');
    }),
  ).rejects.toThrow('interrupted');
  await new LocalPluginLinks().link(target(), checkout);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  expect(await readFile(manifestPath, 'utf8')).toBe(original);
  expect(await readFile(join(workspace, 'uapkg.lock'), 'utf8')).toBe('old lock');
  expect(await readFile(join(workspace, 'Game.uproject'), 'utf8')).toBe('independent edit');
});

it('checks the descriptor for the same upstream and allows a new one for a changed release', async () => {
  const source = release();
  const upstream = JSON.stringify([source.registryId, source.version, source.integrity]);
  await links.link({ ...target(), upstream, expectedDescriptor: 'Mesh' }, checkout, save);
  await rename(join(canonical, 'Mesh.uplugin'), join(canonical, 'NewMesh.uplugin'));
  await expect(restore()).rejects.toThrow('does not match the linked Unreal descriptor');
  await links.unlink(
    target(),
    '../checkout',
    (use) => use(canonical, { ...source, version: '2.0.0' }),
    () => save(),
  );
  expect(await readFile(join(installed, 'NewMesh.uplugin'), 'utf8')).toBe('{}');
  expect(await readFile(join(checkout, 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it.each([
  {
    invalid: { name: 'unexpected.txt', expected: 'other', contents: 'mine' },
    message: 'Cannot update "unexpected.txt"',
  },
  {
    invalid: { name: 'Game.uproject', expected: 'before', contents: 42 },
    message: 'invalid file contents for "Game.uproject"',
  },
])(
  'requires explicit force to keep a damaged record, skip invalid entries and recover valid edits: $message',
  async ({ invalid, message }) => {
    await links.link(target(), checkout, save);
    const state = join(
      workspace,
      '.uapkg',
      'state',
      'links',
      createHash('sha256').update('mesh').digest('hex'),
      'switch',
    );
    const interrupted = new LocalPluginLinks();
    Object.defineProperty(interrupted, 'rollback', {
      value: async () => {
        throw new Error('interrupted');
      },
    });
    await writeFile(join(workspace, 'unexpected.txt'), 'mine');
    await writeFile(join(workspace, 'Game.uproject'), 'before');
    const data = JSON.stringify(
      [invalid, { name: 'Game.uproject', expected: 'before', contents: 'partially applied' }],
      null,
      2,
    );
    await expect(
      interrupted.link(target(), canonical, async () => {
        await writeFile(join(state, 'game-edits.json'), data);
        await writeFile(join(workspace, 'Game.uproject'), 'partially applied');
        throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    await expect(restore()).rejects.toThrow(message);
    await expect(restore()).rejects.toThrow('Run "uapkg unlink mesh --force"');
    expect(await readFile(join(state, 'game-edits.json'), 'utf8')).toBe(data);
    const result = await links.unlink(
      { ...target(), force: true },
      '../checkout',
      (use) => use(canonical, release()),
      () => save(),
    );
    expect(result.preservedPaths).toHaveLength(1);
    expect(await readFile(join(workspace, result.preservedPaths[0]!), 'utf8')).toBe(data);
    expect(await readFile(join(workspace, 'unexpected.txt'), 'utf8')).toBe('mine');
    expect(await readFile(join(workspace, 'Game.uproject'), 'utf8')).toBe('before');
    expect(await mountedSource(installed)).not.toBe(await realpath(checkout));
  },
);

it('discards unsaved installed edits on a forced link and keeps external edits', async () => {
  await writeFile(join(canonical, 'Fix.cpp'), 'saved patch');
  await writeFile(join(installed, 'Fix.cpp'), 'saved patch');
  await releases.record(workspace, release(), await packageFiles(installed));
  await writeFile(join(installed, 'Fix.cpp'), 'unsaved edit');
  await writeFile(join(installed, 'local.cpp'), 'unfinished work');
  await symlink(checkout, join(installed, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(checkout, 'local-edit.cpp'), 'external');
  const result = await links.link({ ...target(), force: true }, checkout, save);
  expect(result.preservedPaths).toEqual([]);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  await expect(realpath(join(workspace, '.uapkg', 'preserved'))).rejects.toMatchObject({ code: 'ENOENT' });
  await restore();
  expect(await readFile(join(installed, 'Fix.cpp'), 'utf8')).toBe('saved patch');
  await expect(readFile(join(installed, 'local.cpp'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(checkout, 'local-edit.cpp'), 'utf8')).toBe('external');
});

it('restores the dirty installed plugin if committing a forced link fails', async () => {
  const originalFiles = await packageFiles(installed);
  await writeFile(join(installed, 'local.cpp'), 'unsaved');
  await expect(
    links.link({ ...target(), force: true }, checkout, async () => {
      expect(await mountedSource(installed)).toBe(await realpath(checkout));
      throw new Error('manifest write failed');
    }),
  ).rejects.toThrow('manifest write failed');
  expect(await readFile(join(installed, 'local.cpp'), 'utf8')).toBe('unsaved');
  expect(await releases.ownedFiles(workspace, 'mesh', installPath)).toEqual(originalFiles);
  await expect(realpath(join(workspace, '.uapkg', 'preserved'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('finishes a committed forced discard after restart', async () => {
  await writeFile(join(installed, 'local.cpp'), 'unsaved');
  const interrupted = new LocalPluginLinks();
  Object.defineProperty(interrupted, 'finish', {
    value: async () => {
      throw new Error('interrupted after commit');
    },
  });
  await expect(interrupted.link({ ...target(), force: true }, checkout, save)).rejects.toThrow(
    'interrupted after commit',
  );
  const work = join(workspace, '.uapkg', 'state', 'links', createHash('sha256').update('mesh').digest('hex'), 'switch');
  expect(await readFile(join(work, 'previous', 'local.cpp'), 'utf8')).toBe('unsaved');

  const resumed = await links.link(target(), checkout, save);
  expect(resumed.linked).toBe(true);
  expect(resumed.preservedPaths).toEqual([]);
  await expect(realpath(work)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(realpath(join(workspace, '.uapkg', 'preserved'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  { copied: true, changed: false },
  { copied: true, changed: true },
  { copied: false, changed: true },
])(
  'rechecks the staged plugin before finishing an interrupted switch (copied: $copied, manifest changed: $changed)',
  async ({ copied, changed }) => {
    if (copied) {
      await rename(installed, join(temp, 'original-install'));
      await cp(canonical, installed, { recursive: true });
    }
    await writeFile(join(installed, 'local.cpp'), 'replacement edit');
    const interrupted = new LocalPluginLinks();
    Object.defineProperty(interrupted, 'finish', {
      value: async () => {
        throw new Error('interrupted after commit');
      },
    });
    const expected = { ...target(), expectedDescriptor: 'Mesh' };
    await expect(interrupted.link({ ...expected, force: true }, checkout, save)).rejects.toThrow(
      'interrupted after commit',
    );
    const work = join(
      workspace,
      '.uapkg',
      'state',
      'links',
      createHash('sha256').update('mesh').digest('hex'),
      'switch',
    );
    const staged = join(work, 'previous');
    expect(await readFile(join(staged, 'local.cpp'), 'utf8')).toBe('replacement edit');
    if (changed) await writeFile(join(staged, 'uapkg.json'), JSON.stringify({ ...plugin, name: 'other' }));

    const resumed = await links.link(expected, checkout, save);
    expect(resumed.linked).toBe(true);
    if (changed) {
      expect(resumed.preservedPaths).toHaveLength(1);
      const kept = join(workspace, resumed.preservedPaths[0]!);
      expect(JSON.parse(await readFile(join(kept, 'uapkg.json'), 'utf8')).name).toBe('other');
      expect(await readFile(join(kept, 'local.cpp'), 'utf8')).toBe('replacement edit');
    } else {
      expect(resumed.preservedPaths).toEqual([]);
      await expect(realpath(join(workspace, '.uapkg', 'preserved'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await expect(realpath(work)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('discards installed edits on forced unlink when the link override was never activated', async () => {
  await save('../checkout');
  const manifest = ProjectManifestSchema.parse(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8')));
  const current = { ...target(), manifest };
  const stage: Parameters<typeof links.unlink>[2] = (use) => use(canonical, release());
  await writeFile(join(installed, 'local.cpp'), 'unsaved');
  await writeFile(join(checkout, 'local.cpp'), 'external');
  await writeFile(join(canonical, 'Fix.cpp'), 'saved patch');

  await expect(links.unlink(current, '../checkout', stage, () => save())).rejects.toThrow('uapkg unlink mesh --force');
  expect(await readFile(join(installed, 'local.cpp'), 'utf8')).toBe('unsaved');
  const result = await links.unlink({ ...current, force: true }, '../checkout', stage, () => save());
  expect(result.preservedPaths).toEqual([]);
  expect(await readFile(join(installed, 'Fix.cpp'), 'utf8')).toBe('saved patch');
  await expect(readFile(join(installed, 'local.cpp'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(checkout, 'local.cpp'), 'utf8')).toBe('external');
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8')).overrides).toBeUndefined();
});

it('keeps a different folder that replaces the staged installation during a forced switch', async () => {
  await writeFile(join(installed, 'local.cpp'), 'unsaved');
  const staged = join(
    workspace,
    '.uapkg',
    'state',
    'links',
    createHash('sha256').update('mesh').digest('hex'),
    'switch',
    'previous',
  );
  const result = await links.link({ ...target(), force: true }, checkout, async (local) => {
    await rename(staged, join(temp, 'displaced-installation'));
    await mkdir(staged);
    await writeFile(join(staged, 'unrelated.txt'), 'foreign folder');
    await save(local);
  });
  expect(result.preservedPaths).toHaveLength(1);
  expect(await readFile(join(workspace, result.preservedPaths[0]!, 'unrelated.txt'), 'utf8')).toBe('foreign folder');
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
});

it('keeps a different declared package when the original install directory is reused', async () => {
  await writeFile(join(installed, 'uapkg.json'), JSON.stringify({ ...plugin, name: 'other' }));
  await writeFile(join(installed, 'local.cpp'), 'other plugin edit');
  const result = await links.link({ ...target(), force: true, expectedDescriptor: 'Mesh' }, checkout, save);
  expect(result.preservedPaths).toHaveLength(1);
  const kept = join(workspace, result.preservedPaths[0]!);
  expect(JSON.parse(await readFile(join(kept, 'uapkg.json'), 'utf8')).name).toBe('other');
  expect(await readFile(join(kept, 'local.cpp'), 'utf8')).toBe('other plugin edit');
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
});

it.each(['.git', '.uapkg'])('protects nested %s data even with force', async (reserved) => {
  const dir = join(installed, 'nested', reserved);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'keep'), 'project data');
  await expect(links.link({ ...target(), force: true }, checkout, save)).rejects.toThrow(/Protected|protected/);
  expect(await readFile(join(dir, 'keep'), 'utf8')).toBe('project data');
});

it.each(['.git', '.uapkg'])('keeps a matching replacement with nested %s in place during unlink', async (reserved) => {
  await links.link(target(), checkout, save);
  await rm(installed, { recursive: true });
  await cp(canonical, installed, { recursive: true });
  const protectedData = join(installed, 'nested', reserved);
  await mkdir(protectedData, { recursive: true });
  await writeFile(join(protectedData, 'keep'), 'project data');
  await expect(
    links.unlink(
      { ...target(), force: true },
      '../checkout',
      (use) => use(canonical, release()),
      () => save(),
    ),
  ).rejects.toThrow(/Protected|protected/);
  expect(await readFile(join(protectedData, 'keep'), 'utf8')).toBe('project data');
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8')).overrides.mesh.link).toBe('../checkout');
});

it('rechecks both install paths and recovers both replacement plugins when unlink cannot commit', async () => {
  await links.link(target(), checkout, save);
  await rm(installed, { recursive: true });
  await cp(canonical, installed, { recursive: true });
  await writeFile(join(installed, 'uapkg.json'), JSON.stringify({ ...plugin, name: 'other' }));
  await writeFile(join(installed, 'local.cpp'), 'other plugin edit');
  const moved = { ...target(), force: true, installPath: InstallPathSchema.parse('Plugins/Relocated') };
  const destination = join(workspace, moved.installPath);
  await cp(canonical, destination, { recursive: true });
  await writeFile(join(destination, 'local.cpp'), 'mesh edit');
  const stage: Parameters<typeof links.unlink>[2] = (use) => use(canonical, release());
  await expect(
    links.unlink(moved, '../checkout', stage, async () => {
      throw new Error('manifest changed');
    }),
  ).rejects.toThrow('manifest changed');
  expect(await readFile(join(installed, 'local.cpp'), 'utf8')).toBe('other plugin edit');
  expect(await readFile(join(destination, 'local.cpp'), 'utf8')).toBe('mesh edit');

  const result = await links.unlink(moved, '../checkout', stage, () => save());
  expect(result.preservedPaths).toHaveLength(1);
  expect(await readFile(join(workspace, result.preservedPaths[0]!, 'local.cpp'), 'utf8')).toBe('other plugin edit');
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(destination, 'local.cpp'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(destination, 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it('rolls back a forced unlink with two occupied paths and keeps both originals after success', async () => {
  await links.link(target(), checkout, save);
  await rename(installed, join(temp, 'old-link'));
  await mkdir(installed);
  await writeFile(join(installed, 'mine.cpp'), 'my folder');
  const moved = { ...target(), installPath: InstallPathSchema.parse('Plugins/Moved'), force: true };
  const destination = join(workspace, moved.installPath);
  await writeFile(destination, 'my regular file');
  const stage: Parameters<typeof links.unlink>[2] = (use) => use(canonical, release());
  await expect(
    links.unlink(moved, '../missing', stage, async () => {
      throw new Error('manifest changed');
    }),
  ).rejects.toThrow('manifest changed');
  expect(await readFile(join(installed, 'mine.cpp'), 'utf8')).toBe('my folder');
  expect(await readFile(destination, 'utf8')).toBe('my regular file');
  const kept = (await links.unlink(moved, '../missing', stage, () => save())).preservedPaths;
  expect(kept).toHaveLength(2);
  expect(
    await readFile(
      join(
        workspace,
        kept.find((path) => path.endsWith('-Mesh'))!,
        'mine.cpp',
      ),
      'utf8',
    ),
  ).toBe('my folder');
  expect(
    await readFile(
      join(
        workspace,
        kept.find((path) => path.endsWith('-Moved'))!,
      ),
      'utf8',
    ),
  ).toBe('my regular file');
  expect(await readFile(join(destination, 'Mesh.uplugin'), 'utf8')).toBe('{}');
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reinstalls the current managed source if a manifest local path was never linked', async () => {
  await save('../checkout');
  await writeFile(join(canonical, 'change.cpp'), 'updated package');
  const result = await restore();
  expect(result.preservedPaths).toEqual([]);
  expect(await readFile(join(installed, 'change.cpp'), 'utf8')).toBe('updated package');
});

it('detaches an exact recorded link on dependency removal and rolls back a failed project edit', async () => {
  await links.link(target(), checkout, save);
  const original = await readFile(join(workspace, 'uapkg.json'), 'utf8');
  await expect(
    links.detach(target(), async () => {
      throw new Error('project edit failed');
    }),
  ).rejects.toThrow('project edit failed');
  expect((await links.inspect(target(), checkout)).linked).toBe(true);
  const edits = [
    { name: 'uapkg.json', expected: original, contents: JSON.stringify(game) },
    { name: 'uapkg.lock', expected: null, contents: '{"packages":{}}' },
  ];
  const result = await links.detach(target(), () => links.saveGameEdits(target(), edits));
  expect(result.preservedPaths).toEqual([]);
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await links.hasState(target())).toBe(false);
  expect(await readFile(join(workspace, 'uapkg.lock'), 'utf8')).toBe('{"packages":{}}');
  expect(await readFile(join(checkout, 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it('detaches a verified custom-path mount after losing state and removing the dependency', async () => {
  await mkdir(join(checkout, 'Source'));
  await writeFile(join(checkout, 'Source/mesh.cpp'), 'live');
  await links.link(target(), checkout, save);
  await rm(join(workspace, '.uapkg/state'), { recursive: true });
  await links.detach(target(), () => save(), []);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  const result = await links.detach(target(), () => save());
  expect(result.preservedPaths).toEqual([]);
  expect(await entryIdentity(installed)).toBeUndefined();
  expect(await readFile(join(checkout, 'Source/mesh.cpp'), 'utf8')).toBe('live');
});

it('leaves an unowned replacement in place when detaching a removed dependency', async () => {
  await links.link(target(), checkout, save);
  await rename(installed, join(temp, 'original-link'));
  await symlink(canonical, installed, process.platform === 'win32' ? 'junction' : 'dir');
  await links.detach(target(), () => save());
  expect(await mountedSource(installed)).toBe(await realpath(canonical));
  await links.detach(target(), () => save());
  expect(await mountedSource(installed)).toBe(await realpath(canonical));
});

it('reinstalls a missing linked plugin in place without asking for a link command', async () => {
  await links.link(target(), checkout, save);
  await rm(installed, { recursive: true });
  await rename(checkout, checkout + '-moved');
  await writeFile(join(canonical, 'fix.cpp'), 'saved patch');
  expect((await restore()).preservedPaths).toEqual([]);
  expect(await readFile(join(installed, 'fix.cpp'), 'utf8')).toBe('saved patch');
  expect(await readFile(join(checkout + '-moved', 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it('recreates a missing link and restores the prior receipt after a failed commit', async () => {
  const pluginTarget = { ...target(), upstream: 'locked-release' };
  await links.link(pluginTarget, checkout, save);
  await writeFile(join(checkout, 'work.cpp'), 'keep these edits');
  await rm(installed, { recursive: true });
  await expect(links.retainedDescriptor(pluginTarget, 'locked-release')).resolves.toBe('Mesh');
  await expect(
    links.link(pluginTarget, checkout, async () => {
      throw new Error('commit failed');
    }),
  ).rejects.toThrow('commit failed');
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await links.inspect(pluginTarget, checkout)).linked).toBe(false);
  await links.link(pluginTarget, checkout, save);
  expect((await links.link(pluginTarget, checkout, save)).linked).toBe(true);
  expect(await readFile(join(installed, 'work.cpp'), 'utf8')).toBe('keep these edits');
  await restore();
  expect(await readFile(join(checkout, 'work.cpp'), 'utf8')).toBe('keep these edits');
});

it.each(['journal.json', 'link.json'])('rolls back the new link when writing %s fails', async (file) => {
  await links.link(target(), checkout, save);
  await rm(installed, { recursive: true });
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let failed = false;
  await vi.mocked(rename).withImplementation(
    async (from, to) => {
      if (!failed && String(to).endsWith(file)) {
        failed = true;
        throw new Error('state write failed');
      }
      return fs.rename(from, to);
    },
    async () => {
      await expect(links.link(target(), checkout, save)).rejects.toThrow('state write failed');
    },
  );
  await expect(realpath(installed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await links.inspect(target(), checkout)).linked).toBe(false);
  await links.link(target(), checkout, save);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
});

it('replaces a user-created symlink to the same folder without claiming or following it', async () => {
  await links.link(target(), checkout, save);
  await rename(installed, join(temp, 'original-link'));
  await symlink(checkout, installed, process.platform === 'win32' ? 'junction' : 'dir');
  expect((await links.inspect(target(), checkout)).linked).toBe(false);
  const result = await links.link(target(), checkout, save);
  expect(result.preservedPaths).toEqual([]);
  expect((await links.inspect(target(), checkout)).linked).toBe(true);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
});

it('preserves a replacement that appears during exclusive link creation', async () => {
  await links.link(target(), checkout, save);
  await rm(installed, { recursive: true });
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await vi.mocked(rename).withImplementation(
    async (...args) => {
      if (args[1] === installed) {
        await mkdir(installed);
        await writeFile(join(installed, 'keep.txt'), 'unowned');
      }
      return fs.rename(...args);
    },
    async () => {
      await expect(links.link(target(), checkout, save)).rejects.toThrow(/uapkg link mesh|EPERM|ENOTEMPTY|EEXIST/);
    },
  );
  expect(await readFile(join(installed, 'keep.txt'), 'utf8')).toBe('unowned');
});

it('leaves a replacement directory intact if it appears before the new link identity is recorded', async () => {
  await links.link(target(), checkout, save);
  await rm(installed, { recursive: true });
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await vi.mocked(rename).withImplementation(
    async (...args) => {
      await fs.rename(...args);
      if (args[1] === installed) {
        await fs.rename(installed, join(temp, 'moved-during-repair'));
        await mkdir(installed);
        await writeFile(join(installed, 'keep.txt'), 'replacement');
      }
    },
    async () => {
      await expect(links.link(target(), checkout, save)).rejects.toThrow('Install destination changed');
    },
  );
  expect(await readFile(join(installed, 'keep.txt'), 'utf8')).toBe('replacement');
  await rename(installed, join(temp, 'saved-folder'));
  await links.link(target(), checkout, save);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
});

it('checks descriptor collisions and repairs two missing links in the same project', async () => {
  const graph = LockfileSchema.parse({ lockfileVersion: 1, packages: { mesh: entry, other: entry } });
  const manifest = ProjectManifestSchema.parse({
    ...game,
    overrides: {
      mesh: { version: '*', path: 'Plugins/Mesh', link: '../checkout' },
      other: { version: '*', path: 'Plugins/Other', link: '../other-checkout' },
    },
  });
  const meshTarget = { ...target(), lockfile: graph, manifest };
  const otherTarget = { ...meshTarget, name: 'other', installPath: InstallPathSchema.parse('Plugins/Other') };
  const otherCheckout = join(temp, 'other-checkout');
  await mkdir(otherCheckout);
  await writeFile(join(otherCheckout, 'Other.uplugin'), '{}');
  await writeFile(join(otherCheckout, 'uapkg.json'), JSON.stringify({ ...plugin, name: 'other' }));
  await links.link(meshTarget, checkout);
  await links.link(otherTarget, otherCheckout);
  const otherInstalled = join(workspace, otherTarget.installPath);
  await rm(installed, { recursive: true });
  await rm(otherInstalled, { recursive: true });
  await expect(links.assertDescriptorAvailable(meshTarget, manifest, 'Other')).rejects.toThrow('requested by both');
  await links.assertDescriptorAvailable(meshTarget, manifest, 'Mesh');
  await links.link(meshTarget, checkout);
  await links.assertDescriptorAvailable(otherTarget, manifest, 'Other');
  await links.link(otherTarget, otherCheckout);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  expect(await mountedSource(otherInstalled)).toBe(await realpath(otherCheckout));
});

it('identifies missing paths, manifest mismatches, and ambiguous descriptors before changing the game', async () => {
  const sibling = join(temp, 'MeshTools');
  const manifest = await readFile(join(workspace, 'uapkg.json'), 'utf8');
  await expect(links.link(target(), sibling, save)).rejects.toThrow(
    new Error(
      'No plugin folder found at "../MeshTools" for mesh.\nUse the folder containing the plugin\'s .uplugin file.',
    ),
  );
  await rename(checkout, sibling);
  const wrongManifest = JSON.stringify({ ...plugin, name: 'other' });
  await writeFile(join(sibling, 'uapkg.json'), wrongManifest);
  await expect(links.link(target(), sibling, save)).rejects.toThrow(
    new Error(
      'The name field in ../MeshTools/uapkg.json is "other".\nUse the folder whose uapkg.json has "name": "mesh".',
    ),
  );
  expect(await readFile(join(sibling, 'uapkg.json'), 'utf8')).toBe(wrongManifest);
  await unlink(join(sibling, 'uapkg.json'));
  await expect(links.link(target(), sibling, save)).rejects.toThrow(
    new Error('No uapkg.json in ../MeshTools.\nUse the folder whose uapkg.json has "name": "mesh".'),
  );
  await writeFile(join(sibling, 'Other.uplugin'), '{}');
  await expect(links.link(target(), sibling, save)).rejects.toThrow(
    new Error(
      'Expected one .uplugin file in ../MeshTools. Found Mesh.uplugin, Other.uplugin.\nUse the folder with exactly one regular .uplugin file at its top level.',
    ),
  );
  expect(await readFile(join(workspace, 'uapkg.json'), 'utf8')).toBe(manifest);
  expect(await readFile(join(installed, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(plugin));
  expect(await readFile(join(sibling, 'Other.uplugin'), 'utf8')).toBe('{}');
});

it('validates identity and the locked graph, including a plain Git plugin by its descriptor', async () => {
  await expect(links.link({ ...target(), name: 'absent' }, checkout, save)).rejects.toThrow(
    new Error('absent is missing from uapkg.lock.\nRun "uapkg install" to update the lockfile.'),
  );
  await writeFile(join(checkout, 'uapkg.json'), JSON.stringify({ ...plugin, dependencies: { missing: '^1' } }));
  await expect(links.link(target(), checkout, save)).rejects.toThrow('missing');
  await unlink(join(checkout, 'uapkg.json'));
  const git = { url: 'https://example.com/source.git', commit: 'c'.repeat(40), descriptor: 'Mesh', plain: true };
  const plain = LockfileSchema.parse({ lockfileVersion: 1, packages: { mesh: { ...entry, version: '0.0.0', git } } });
  await rename(join(checkout, 'Mesh.uplugin'), join(checkout, 'Other.uplugin'));
  await expect(links.link({ ...target(), lockfile: plain }, checkout, save)).rejects.toThrow(
    new Error(
      '../checkout contains Other.uplugin.\nUse the folder containing Mesh.uplugin for the version of mesh in uapkg.lock.',
    ),
  );
  await rename(join(checkout, 'Other.uplugin'), join(checkout, 'Mesh.uplugin'));
  await links.link({ ...target(), lockfile: plain }, checkout, save);
  expect(await mountedSource(installed)).toBe(await realpath(checkout));
  expect(pluginInstallPath('mesh', plain)).toBe('Plugins/uapkg/mesh');
});

it('validates linked shard requirements against the pinned consumer edge, including source and version', async () => {
  const id = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const graph = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: { mesh: { ...entry, shards: { common: id } } },
    shards: { [id]: { ...entry, name: 'common' }, [other]: { ...entry, name: 'common', version: '2.0.0' } },
  });
  const check = async (shards: Record<string, unknown>) => {
    await writeFile(join(checkout, 'uapkg.json'), JSON.stringify({ ...plugin, dependencies: shards }));
    return links.inspect({ ...target(), lockfile: graph }, checkout);
  };
  expect(await check({ common: '^1' })).toMatchObject({ descriptor: 'Mesh' });
  await expect(check({ missing: '*' })).rejects.toThrow(/missing from uapkg.lock.*\n.*local:/);
  for (const value of [
    { common: '^2' },
    { common: { version: '^1', registry: 'private' } },
    { common: { git: 'https://example.com/shard.git' } },
    { common: 'local:../common' },
  ]) {
    await expect(check(value)).rejects.toThrow(/shard .*incompatible.*local:/);
  }
  expect(await readFile(join(installed, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(plugin));
});

it('accepts a branch that resolved to the same locked shard commit as another consumer', async () => {
  const id = 'a'.repeat(64),
    url = 'https://example.com/shard.git',
    commit = 'a'.repeat(40);
  const graph = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: { mesh: { ...entry, shards: { common: id } } },
    shards: {
      [id]: {
        ...entry,
        name: 'common',
        git: { url, commit, requestedCommit: commit },
        gitSelectors: ['commit:' + commit, 'branch:main'],
      },
    },
  });
  const check = async (branch: string) => {
    await writeFile(
      join(checkout, 'uapkg.json'),
      JSON.stringify({ ...plugin, dependencies: { common: { git: url, branch } } }),
    );
    return links.inspect({ ...target(), lockfile: graph }, checkout);
  };
  expect(await check('main')).toMatchObject({ descriptor: 'Mesh' });
  await expect(check('other')).rejects.toThrow('incompatible');
});

it('a linked plugin can only use a local dependency already locked at the same physical path', async () => {
  const graph = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: { mesh: entry, other: { ...entry, local: '../other' } },
  });
  await mkdir(join(temp, 'other'));
  const check = async (spec: string) => {
    await writeFile(join(checkout, 'uapkg.json'), JSON.stringify({ ...plugin, dependencies: { other: spec } }));
    return links.inspect({ ...target(), lockfile: graph }, checkout);
  };
  expect(await check('local:../other')).toMatchObject({ descriptor: 'Mesh' });
  await expect(check('local:../canonical')).rejects.toThrow('local:');
  await expect(check('local:../missing')).rejects.toThrow('local:');
});

it('scopes link receipts to each game and rejects self-links and unmanaged destinations', async () => {
  await expect(links.link(target(), installed, save)).rejects.toThrow('overlaps');
  const secondGame = join(temp, 'another-game');
  const other = { ...target(), workspace: secondGame };
  const otherInstalled = join(secondGame, installPath);
  await mkdir(otherInstalled, { recursive: true });
  await writeFile(join(otherInstalled, 'local.txt'), 'keep');
  await expect(links.link(other, checkout)).rejects.toThrow('uapkg link mesh ../checkout --force');
  expect(await readFile(join(otherInstalled, 'local.txt'), 'utf8')).toBe('keep');
  await rm(otherInstalled, { recursive: true });
  await links.link(target(), checkout, save);
  await links.link(other, checkout);
  await restore();
  expect(await mountedSource(otherInstalled)).toBe(await realpath(checkout));
  expect(await mountedSource(installed)).not.toBe(await realpath(checkout));
});

it('excludes a concurrent managed writer before switching to a checkout', async () => {
  await withManagedPluginEntry(workspace, 'mesh', async () => {
    await expect(links.link(target(), checkout, save)).rejects.toThrow('in progress');
    expect(await mountedSource(installed)).not.toBe(await realpath(checkout));
  });
  await links.link(target(), checkout, save);
  await expect(withManagedPluginEntry(workspace, 'mesh', async () => {})).rejects.toThrow('Run "uapkg unlink mesh"');
});

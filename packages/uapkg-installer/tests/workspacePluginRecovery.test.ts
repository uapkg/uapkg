import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installedReceiptPath, projectTransactionsDirectory, sha256 } from '@uapkg/common';
import { InstallPathSchema, PackageNameSchema } from '@uapkg/common-schema';
import { readLocalPackage } from '@uapkg/package-manifest';
import { LockfileSchema } from '@uapkg/package-manifest-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { InstallContext } from '../src/core/InstallContext.ts';
import { recoverInstallTransactions } from '../src/core/InstallTransaction.ts';
import { isolatedMarker, readIsolated } from '../src/core/IsolatedPlugin.ts';
import { entryIdentity } from '../src/core/LocalPluginCheckout.ts';
import { LocalPluginLinks } from '../src/core/LocalPluginLinks.ts';
import { activateLocalPlugin, inspectLocalPlugin, localMounts, removeMount } from '../src/core/LocalPluginMounts.ts';
import { VerifiedReleaseStore } from '../src/core/VerifiedReleaseStore.ts';

vi.mock(import('node:fs/promises'), async (load) => {
  const fs = await load();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});

const name = PackageNameSchema.parse('mesh');
const installPath = InstallPathSchema.parse('Plugins/Custom/Mesh');
const version = '1.2.0';
const lockfile = LockfileSchema.parse({
  lockfileVersion: 1,
  packages: { mesh: { version, registry: 'default', integrity: 'sha256:' + 'a'.repeat(64) } },
});
let base: string, workspace: string, installed: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'uapkg-project-switch-'));
  workspace = join(base, 'game');
  installed = join(workspace, installPath);
  await mkdir(workspace);
  await writeFile(join(workspace, 'uapkg.json'), JSON.stringify({ kind: 'project', name: 'game', version }));
  for (const checkout of ['first', 'second']) {
    const source = join(base, checkout);
    await mkdir(join(source, 'Source'), { recursive: true });
    await writeFile(join(source, 'uapkg.json'), JSON.stringify({ kind: 'plugin', name, version }));
    await writeFile(join(source, 'Mesh.uplugin'), '{}');
    await writeFile(join(source, 'Source', 'Mesh.cpp'), checkout);
  }
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function activate(folder: string) {
  const pkg = await readLocalPackage(workspace, '../' + folder, name, 'plugin');
  const lock = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: { mesh: { version, registry: 'default', local: pkg.local, integrity: pkg.integrity } },
  });
  const previous = (await localMounts(workspace)).get(name);
  const entry = lock.packages[name]!;
  const local = await inspectLocalPlugin(workspace, installPath, entry, pkg, [], previous);
  await activateLocalPlugin(workspace, name, installPath, entry, local, previous);
}

async function recover() {
  await expect(recoverInstallTransactions(workspace, true)).rejects.toThrow('unfinished');
  await recoverInstallTransactions(workspace);
  await recoverInstallTransactions(workspace);
  expect(await readdir(await projectTransactionsDirectory(workspace, false))).toEqual([]);
}

it('restores an empty project or a parked local plugin and its receipt across interrupted switches', async () => {
  const fresh = await InstallContext.create(workspace);
  await fresh.publish(() => activate('first'));
  expect((await localMounts(workspace)).has(name)).toBe(true);
  await recover();
  expect(await entryIdentity(installed)).toBeUndefined();
  expect((await localMounts(workspace)).size).toBe(0);

  await activate('first');
  const prior = (await localMounts(workspace)).get(name)!;
  await writeFile(join(installed, 'User.txt'), 'kept');
  for (const action of [() => activate('second'), () => removeMount(workspace, prior)]) {
    const tx = await InstallContext.create(workspace);
    await tx.publish(action);
    expect(await entryIdentity(installed)).not.toBe(prior.identity);
    await recover();
    expect((await localMounts(workspace)).get(name)).toEqual(prior);
    expect(await readFile(join(installed, 'User.txt'), 'utf8')).toBe('kept');
    expect(await readFile(join(installed, 'Source/Mesh.cpp'), 'utf8')).toBe('first');
  }
  const commit = await InstallContext.create(workspace);
  await commit.publish(() => activate('second'));
  await commit.commit();
  await recover();
  expect(await readFile(join(installed, 'Source/Mesh.cpp'), 'utf8')).toBe('second');
  const preserved = join(workspace, '.uapkg', 'preserved');
  const backup = (await readdir(preserved)).find((entry) => entry.startsWith('mount-'));
  expect(await readFile(join(preserved, backup!, 'User.txt'), 'utf8')).toBe('kept');
  expect(await readFile(join(base, 'first', 'Source/Mesh.cpp'), 'utf8')).toBe('first');
});

it('restores refresh markers and copies, preserving concurrent edits until the conflict is resolved', async () => {
  await activate('first');
  const descriptor = join(installed, 'Mesh.uplugin');
  const marker = join(installed, isolatedMarker);
  const prior = await readFile(marker);
  const next = '{"Version":2}';
  await writeFile(join(base, 'first', 'Mesh.uplugin'), next);
  const tx = await InstallContext.create(workspace);
  await tx.publish(() => activate('first'));
  expect(await readFile(descriptor, 'utf8')).toBe(next);
  await writeFile(descriptor, 'edited by user');
  await expect(recoverInstallTransactions(workspace)).rejects.toThrow('replaced or edited');
  expect(await readFile(descriptor, 'utf8')).toBe('edited by user');
  await writeFile(descriptor, next);
  await recover();
  expect(await readFile(marker)).toEqual(prior);
  expect(await readFile(descriptor, 'utf8')).toBe('{}');
  const commit = await InstallContext.create(workspace);
  await commit.publish(() => activate('first'));
  await commit.commit();
  await recover();
  expect(await readFile(descriptor, 'utf8')).toBe(next);
  expect(await readFile(marker)).not.toEqual(prior);
});

it('recovers automatic development links according to the install decision and keeps the checkout intact', async () => {
  const target = { workspace, name, installPath, lockfile, automatic: true };
  const links = new LocalPluginLinks();
  const receipt = join(workspace, '.uapkg/state/links', sha256(name), 'link.json');
  const first = await InstallContext.create(workspace);
  await first.publish(() => links.link(target, join(base, 'first')));
  await recover();
  expect(await entryIdentity(receipt)).toBeUndefined();
  expect(await entryIdentity(installed)).toBeUndefined();
  await links.link(target, join(base, 'first'));
  const prior = await readFile(receipt);
  const identity = await entryIdentity(installed);
  for (const commit of [false, true]) {
    const tx = await InstallContext.create(workspace);
    await tx.publish(() => links.link(target, join(base, 'second')));
    if (commit) await tx.commit();
    await recover();
    expect((await readIsolated(installed))?.source).toBe(await realpath(join(base, commit ? 'second' : 'first')));
    if (!commit) {
      expect(await readFile(receipt)).toEqual(prior);
      expect(await entryIdentity(installed)).toBe(identity);
    }
    expect(await readFile(join(base, 'first', 'Source/Mesh.cpp'), 'utf8')).toBe('first');
  }
});

it('restores a link after an interrupted managed release replacement, without dropping user edits', async () => {
  const target = { workspace, name, installPath, lockfile, automatic: true };
  const links = new LocalPluginLinks();
  const releases = new VerifiedReleaseStore();
  const release = releases.release(workspace, name, lockfile.packages[name]!, 'b'.repeat(64), installPath);
  const installedReceipt = installedReceiptPath(workspace, name);
  const linkReceipt = join(workspace, '.uapkg/state/links', sha256(name), 'link.json');
  await links.link(target, join(base, 'first'));
  const prior = await readFile(linkReceipt);
  const original = await entryIdentity(installed);
  const restore = () =>
    links.unlink(
      { ...target, restoreIdentity: original },
      undefined,
      (use) => use(join(base, 'second'), release),
      async () => {},
    );
  const tx = await InstallContext.create(workspace);
  await tx.publish(restore);
  expect(await entryIdentity(linkReceipt)).toBeUndefined();
  expect(await entryIdentity(installedReceipt)).toBeDefined();
  await writeFile(join(installed, 'Mesh.uplugin'), 'changed');
  await expect(recoverInstallTransactions(workspace)).rejects.toThrow('Move the conflicting entry');
  const preserved = join(base, 'user-modified');
  await rename(installed, preserved);
  await recover();
  expect(await readFile(join(preserved, 'Mesh.uplugin'), 'utf8')).toBe('changed');
  expect(await entryIdentity(installed)).toBe(original);
  expect(await readFile(linkReceipt)).toEqual(prior);
  expect(await entryIdentity(installedReceipt)).toBeUndefined();
  const commit = await InstallContext.create(workspace);
  await commit.publish(restore);
  await commit.commit();
  await recover();
  expect(await entryIdentity(linkReceipt)).toBeUndefined();
  expect(await entryIdentity(installedReceipt)).toBeDefined();
  expect(await readFile(join(installed, 'Source/Mesh.cpp'), 'utf8')).toBe('second');
  expect(await readFile(join(base, 'first/Source/Mesh.cpp'), 'utf8')).toBe('first');
});

it.each([false, true])('recovers if interrupted after retiring a mount journal (committed %s)', async (committed) => {
  const tx = await InstallContext.create(workspace);
  await tx.publish(() => activate('first'));
  if (committed) await tx.commit();
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const step = join(tx.directory, '000000001.json');
  await vi.mocked(unlink).withImplementation(
    async (file) => {
      if (file === step) throw Error('interrupted');
      return fs.unlink(file);
    },
    async () => {
      await expect(recoverInstallTransactions(workspace)).rejects.toThrow('interrupted');
    },
  );
  expect(await entryIdentity(step + '.done')).toBeDefined();
  await recover();
  expect((await localMounts(workspace)).has(name)).toBe(committed);
  expect(!!(await entryIdentity(installed))).toBe(committed);
});

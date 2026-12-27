import { expectPluginMount } from './fixtures/pluginMount.ts';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { PackageNameSchema } from '@uapkg/common-schema';
import { stableStringify, withForce } from '@uapkg/common';
import { ok } from '@uapkg/diagnostics';
import { patchBase, serializePluginPatch } from '@uapkg/package-manifest';
import { LockfileSchema } from '@uapkg/package-manifest-schema';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { CompositionRoot } from '../../src/app/CompositionRoot.ts';
import { LocalPluginCommand } from '../../src/commands/LocalPluginCommand.ts';
import { gitTrackedPluginFileCount } from '../../src/commands/ProjectGit.ts';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let directory: string, workspace: string, checkout: string;
let root: CompositionRoot;
const manifest = { name: 'game', version: '1.0.0', kind: 'project', dependencies: { mesh: '^1.0.0' } };
const plugin = { name: 'mesh', kind: 'plugin', version: '1.0.0' };
const write = (file: string, data: unknown) => writeFile(file, JSON.stringify(data));
const link = () => new LocalPluginCommand(root, { command: 'link', packageName: 'mesh', checkout }).execute();

it('links the package named by a folder and records its project-relative path', async () => {
  const folder = '../Mesh work';
  await rename(checkout, join(workspace, folder));
  const report = vi.spyOn(root.json, 'emitSuccess');
  const options = { command: 'link', checkout: folder, outputFormat: 'json' } as const;
  for (const dryRun of [true, false]) {
    expect(await new LocalPluginCommand(root, { ...options, dryRun }).execute()).toBe(0);
    expect(report.mock.lastCall?.[1]).toMatchObject({ packageName: 'mesh', link: folder });
    const project = JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8'));
    if (dryRun) expect(project.overrides).toBeUndefined();
    else expect(project.overrides.mesh).toBe('link:' + folder);
  }
});

it('resolves a folder-only argument from the invoking directory and requires a project dependency', async () => {
  const subdir = join(workspace, 'Source');
  await mkdir(subdir);
  await write(join(workspace, 'uapkg.json'), { ...manifest, dependencies: {} });
  const project = await readFile(join(workspace, 'uapkg.json'));
  const lock = await readFile(join(workspace, 'uapkg.lock'));
  const report = JSON.parse(await fixtureCli(subdir, ['link', join('..', '..', 'checkout'), '--dry-run', '--json'], 1));
  expect(report.diagnostics[0]).toMatchObject({
    message: expect.stringContaining('The project does not depend on "mesh"'),
    data: { packageName: 'mesh' },
  });
  expect(await readFile(join(workspace, 'uapkg.json'))).toEqual(project);
  expect(await readFile(join(workspace, 'uapkg.lock'))).toEqual(lock);
});

it('explains the named form for a plain Git folder with no manifest and keeps scoped name repair', async () => {
  const folder = '../Mesh work';
  await rm(join(checkout, 'uapkg.json'));
  await rename(checkout, join(workspace, folder));
  const plain = JSON.parse(await fixtureCli(workspace, ['link', folder, '--dry-run', '--json'], 1));
  expect(plain.diagnostics[0].message).toContain('uapkg link <package-name> "../Mesh work"');
  const named = JSON.parse(await fixtureCli(workspace, ['link', '@team/mesh', '--dry-run', '--json'], 1));
  expect(named.diagnostics[0].message).toContain('uapkg.json has no local folder for @team/mesh.');
});

it('reports a project diagnostic without creating game state in a standalone plugin', async () => {
  const result = await fixtureCli(checkout, ['link', 'mesh', '.', '--json'], 1);
  expect(JSON.parse(result)).toMatchObject({
    command: 'link',
    status: 'error',
    diagnostics: [
      {
        code: 'PROJECT_MANIFEST_REQUIRED',
        message: expect.stringContaining(`No project manifest found in "${checkout}"`),
      },
    ],
  });
  await expect(lstat(join(checkout, '.uapkg'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('identifies a malformed manifest before linking and writes a missing lockfile with the link', async () => {
  const file = join(workspace, 'uapkg.json');
  await writeFile(file, '{');
  expect(
    JSON.parse(await fixtureCli(workspace, ['link', 'mesh', checkout, '--json'], 1)).diagnostics[0].message,
  ).toContain(`Fix the JSON in "${file}" and retry.`);
  await write(file, manifest);
  await rm(join(workspace, 'uapkg.lock'));
  expect(await link()).toBe(0);
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.lock'), 'utf8')).packages.mesh.version).toBe('1.0.0');
  await expectPluginMount(join(workspace, 'Plugins/uapkg/mesh'), checkout);
});

it('returns success for an unlinked package without opening a lockfile or registry', async () => {
  await rm(join(workspace, 'uapkg.lock'));
  const report = JSON.parse(await fixtureCli(workspace, ['unlink', 'absent', '--json']));
  expect(report).toMatchObject({ status: 'ok', data: { message: 'absent is already unlinked.' } });
  await expect(lstat(join(workspace, 'uapkg.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('explains how to supply a source for a new link or replace a missing recorded folder', async () => {
  const projectFile = join(workspace, 'uapkg.json');
  const lock = join(workspace, 'uapkg.lock');
  await rm(lock);
  const args = ['link', 'mesh', '--force', '--json'];
  const fresh = JSON.parse(await fixtureCli(workspace, args, 1));
  expect(fresh.diagnostics[0].message).toContain('uapkg.json has no local folder for mesh.');
  expect(fresh.diagnostics[0].message).toContain('uapkg link mesh <plugin-folder>');
  const recorded = JSON.stringify({ ...manifest, overrides: { mesh: { link: '../moved-plugin' } } });
  await writeFile(projectFile, recorded);
  const source = join(workspace, 'Source');
  await mkdir(source);
  const missing = JSON.parse(await fixtureCli(source, args, 1));
  expect(missing.diagnostics[0].message).toContain('uapkg.json links mesh to "../moved-plugin"');
  expect(missing.diagnostics[0].message).toContain('uapkg link mesh <plugin-folder>');
  expect(await readFile(projectFile, 'utf8')).toBe(recorded);
  await expect(lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(lstat(join(workspace, 'Plugins', 'uapkg', 'mesh'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps the user-written local path when repairing or rechecking a declared link', async () => {
  const file = join(workspace, 'uapkg.json');
  const original = JSON.stringify({ ...manifest, overrides: { mesh: { link: '../checkout/.' } } }, null, 4);
  await writeFile(file, original);
  const repair = new LocalPluginCommand(root, { command: 'link', packageName: 'mesh' });
  expect(await repair.execute()).toBe(0);
  expect(await repair.execute()).toBe(0);
  expect(await readFile(file, 'utf8')).toBe(original);
  await expectPluginMount(join(workspace, 'Plugins/uapkg/mesh'), checkout);
});

it('shows the schema field and the recovery step when linking with an invalid lockfile', async () => {
  await write(join(workspace, 'uapkg.lock'), { lockfileVersion: 99, packages: {} });
  const result = JSON.parse(await fixtureCli(workspace, ['link', 'mesh', checkout, '--json'], 1));
  expect(result.diagnostics[0].message).toContain('lockfileVersion: This file uses format 99.');
  expect(result.diagnostics[0].message).toContain('Use the uapkg version that created this lockfile.');
});

it.runIf(process.platform === 'win32')(
  'names the folder when it is on a different drive before resolving any package',
  async () => {
    const drive = parse(workspace).root.toUpperCase().startsWith('C:') ? 'D:' : 'C:';
    const folder = join(drive + '/', 'Mesh');
    const message = vi.spyOn(root.diagnostics, 'reportAll');
    const resolver = vi.spyOn(root.packageManifest, 'preparePluginOperation');
    expect(
      await new LocalPluginCommand(root, { command: 'link', packageName: 'mesh', checkout: folder }).execute(),
    ).toBe(1);
    expect(message).toHaveBeenCalledWith([
      expect.objectContaining({ message: `The plugin folder "${folder}" must be on the same drive as the project.` }),
    ]);
    expect(resolver).not.toHaveBeenCalled();
  },
);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'uapkg-link-command-'));
  workspace = join(directory, 'game');
  checkout = join(directory, 'checkout');
  await mkdir(workspace);
  await mkdir(checkout);
  await write(join(workspace, 'uapkg.json'), manifest);
  await write(join(workspace, 'Game.uproject'), { Plugins: [{ Name: 'Other', Enabled: true }] });
  await write(join(workspace, 'uapkg.lock'), {
    lockfileVersion: 1,
    packages: { mesh: { version: '1.0.0', registry: 'default', integrity: 'sha256:' + '1'.repeat(64) } },
  });
  await write(join(checkout, 'uapkg.json'), plugin);
  await write(join(checkout, 'Mesh.uplugin'), {});
  root = new CompositionRoot({ cwd: workspace });
  const registry = root.registryCore.getOrCreateRegistry('default');
  if (!registry.ok) throw new Error(JSON.stringify(registry.diagnostics));
  vi.spyOn(registry.value, 'getPackageManifest').mockResolvedValue(
    ok(
      PackageRegistryManifestSchema.parse({
        name: 'mesh',
        packageSource: { type: 'git', url: 'https://example.invalid/mesh' },
        versions: {
          '1.0.0': {
            private: false,
            meta: { publishedAt: 100 },
            releaseFiles: {
              package: {
                url: 'https://example.invalid/mesh.tgz',
                integrity: { hash: 'sha256:' + '1'.repeat(64), size: 1 },
              },
            },
          },
        },
      }),
    ),
  );
  vi.spyOn(root.installer, 'getLinkReference').mockResolvedValue({
    descriptor: 'Mesh',
    registryId: '3'.repeat(64),
    upstream: 'test',
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

it('previews a first link without creating project state, a lockfile, or its destination', async () => {
  const project = join(workspace, 'uapkg.json');
  const original = await readFile(project);
  const host = await readFile(join(workspace, 'Game.uproject'));
  await rm(join(workspace, 'uapkg.lock'));
  const before = await readdir(workspace);
  const json = vi.spyOn(root.json, 'emitSuccess');
  const command = new LocalPluginCommand(root, {
    command: 'link',
    packageName: 'mesh',
    checkout,
    outputFormat: 'json',
    dryRun: true,
  });
  expect(await command.execute()).toBe(0);
  expect(json).toHaveBeenCalledWith(
    'link',
    expect.objectContaining({
      dryRun: true,
      effects: [],
      projectFiles: expect.arrayContaining(['uapkg.json', 'uapkg.lock', 'Game.uproject']),
      installPath: 'Plugins/uapkg/mesh',
    }),
    [],
  );
  expect(await readFile(project)).toEqual(original);
  expect(await readFile(join(workspace, 'Game.uproject'))).toEqual(host);
  expect(await readdir(workspace)).toEqual(before);
});

it('directs a cold plugin link to install missing shard bindings and sources, even with a saved lock', async () => {
  const id = 'a'.repeat(64);
  const release = { version: '1.0.0', registry: 'default', integrity: 'sha256:' + '1'.repeat(64) };
  const resolved = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: { mesh: { ...release, shards: { common: id } } },
    shards: { [id]: { ...release, name: 'common', path: 'ThirdParty/Common' } },
  });
  vi.spyOn(root.packageManifest, 'preparePluginOperation').mockResolvedValue(ok(resolved));
  const report = vi.spyOn(root.json, 'emitSuccess');
  await rm(join(workspace, 'uapkg.lock'));
  await write(join(checkout, 'uapkg.json'), { ...plugin, dependencies: { common: '^1' } });
  const before = await readdir(checkout);
  const run = async (dryRun = false) => {
    expect(
      await new LocalPluginCommand(root, {
        command: 'link',
        packageName: 'mesh',
        checkout,
        outputFormat: 'json',
        dryRun,
      }).execute(),
    ).toBe(0);
    return report.mock.lastCall?.[1];
  };
  const notice = { installRequired: true, message: expect.stringContaining('"uapkg install"') };
  expect(await run(true)).toMatchObject(notice);
  expect(await run()).toMatchObject(notice);
  expect(await run()).toMatchObject(notice);
  expect(await readdir(checkout)).toEqual(before);

  for (const file of [
    '.uapkg/state/shards/bindings.json',
    'Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs',
    'ThirdParty/Common/include/shard.h',
  ]) {
    const path = join(workspace, file);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, '');
  }
  expect(await run()).not.toHaveProperty('installRequired');
  await rm(join(workspace, 'ThirdParty/Common/include/shard.h'));
  expect(await run()).toMatchObject(notice);
});

it('sorts a changed link lock, preserves extensions and leaves a matching lock byte-for-byte intact', async () => {
  const file = join(workspace, 'uapkg.lock');
  const initial = JSON.parse(await readFile(file, 'utf8'));
  const mesh = { ...initial.packages.mesh, custom: { z: 1, a: 2 } };
  const extended = { ...initial, packages: { mesh }, extra: ['z', 'a'] };
  await write(file, { ...extended, packages: { mesh, removed: initial.packages.mesh } });
  expect(await link()).toBe(0);
  expect(await readFile(file, 'utf8')).toBe(stableStringify(extended, 2) + '\n');
  await write(file, extended);
  expect(await link()).toBe(0);
  expect(await readFile(file, 'utf8')).toBe(JSON.stringify(extended));
});

it('reports a sibling dependency that was resolved but has not been installed', async () => {
  const release = { version: '1.0.0', registry: 'default', integrity: 'sha256:' + '1'.repeat(64) };
  const resolved = LockfileSchema.parse({
    lockfileVersion: 1,
    packages: { mesh: { ...release, dependencies: { tools: '1.0.0' } }, tools: release },
  });
  vi.spyOn(root.packageManifest, 'preparePluginOperation').mockResolvedValue(ok(resolved));
  const report = vi.spyOn(root.json, 'emitSuccess');
  const run = async () => {
    expect(
      await new LocalPluginCommand(root, {
        command: 'link',
        packageName: 'mesh',
        checkout,
        outputFormat: 'json',
      }).execute(),
    ).toBe(0);
    return report.mock.lastCall?.[1];
  };
  expect(await run()).toMatchObject({ installRequired: true });
  expect(await run()).toMatchObject({ installRequired: true });
  await mkdir(join(workspace, 'Plugins/uapkg/tools'));
  expect(await run()).not.toHaveProperty('installRequired');
});

it('warns when a switch affects files in the Git index and leaves that index unchanged', async () => {
  const path = 'Plugins/Mesh [FX]';
  await write(join(workspace, 'uapkg.json'), { ...manifest, overrides: { mesh: { version: '*', path } } });
  const installed = join(workspace, path);
  await mkdir(join(installed, 'Source'), { recursive: true });
  await writeFile(join(installed, 'Source', 'mesh.cpp'), 'source');
  await writeFile(join(installed, 'Mesh.uplugin'), '{}');
  // The project is a subdirectory of the repo. Neither a similarly named folder nor the sibling
  // the new link will point to belongs in the index count for the install path.
  await mkdir(join(workspace, 'Plugins/Mesh F'), { recursive: true });
  await writeFile(join(workspace, 'Plugins/Mesh F/extra.cpp'), 'neighbor');
  const git = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { windowsHide: true });
  git('init', '--quiet', '--template=');
  git('add', '--all');
  await rename(installed, join(workspace, 'old-install'));
  const index = join(directory, '.git', 'index');
  const originalIndex = await readFile(index);
  const json = vi.spyOn(root.json, 'emitSuccess');
  const options = { command: 'link', packageName: 'mesh', checkout, outputFormat: 'json' } as const;
  for (const dryRun of [true, false]) {
    expect(await new LocalPluginCommand(root, { ...options, dryRun }).execute()).toBe(0);
    expect(json.mock.lastCall?.[1]).toMatchObject({
      gitTrackedFiles: { path, count: 2 },
      message: expect.stringContaining(
        `Git tracks 2 files under "${path}". Run "uapkg unlink mesh" before staging changes to this folder.`,
      ),
    });
    expect(await readFile(index)).toEqual(originalIndex);
  }
  expect(await new LocalPluginCommand(root, options).execute()).toBe(0);
  expect(json.mock.lastCall?.[1]).not.toHaveProperty('gitTrackedFiles');
});

it('uses the project index, its case setting, and exact directory boundaries', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { windowsHide: true });
  git('init', '--quiet', '--template=');
  await mkdir(join(workspace, 'Plugins/Mesh'), { recursive: true });
  await writeFile(join(workspace, 'Plugins/Mesh/item.cpp'), 'test');
  await writeFile(join(workspace, 'Plugins/root-file'), 'test');
  git('add', '--all');
  git('config', 'core.ignorecase', 'true');
  vi.stubEnv('GIT_INDEX_FILE', join(checkout, 'unrelated-index'));
  try {
    expect(await gitTrackedPluginFileCount(workspace, 'Plugins/mesh')).toBe(1);
    expect(await gitTrackedPluginFileCount(workspace, 'Plugins/Mes')).toBe(0);
    expect(await gitTrackedPluginFileCount(workspace, 'Plugins/root-file')).toBe(0);
    git('config', 'core.ignorecase', 'false');
    expect(await gitTrackedPluginFileCount(workspace, 'Plugins/mesh')).toBe(0);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('shows the exact preservation destination on the first blocked preview without writing state', async () => {
  const destination = join(workspace, 'Plugins/uapkg/mesh');
  await mkdir(destination, { recursive: true });
  await write(join(destination, 'uapkg.json'), { ...plugin, name: 'other' });
  await write(join(destination, 'Other.uplugin'), {});
  const failure = vi.spyOn(root.json, 'emitError');
  expect(
    await new LocalPluginCommand(root, {
      command: 'link',
      packageName: 'mesh',
      checkout,
      dryRun: true,
      outputFormat: 'json',
    }).execute(),
  ).toBe(1);
  expect(failure).toHaveBeenCalledWith('link', [
    expect.objectContaining({
      message: expect.stringContaining('Would keep other from "Plugins/uapkg/mesh" at ".uapkg/preserved/'),
      data: expect.objectContaining({
        dryRun: true,
        requiresForce: true,
        effects: [expect.objectContaining({ action: 'preserve', packageName: 'other', path: 'Plugins/uapkg/mesh' })],
      }),
    }),
  ]);
  await expect(lstat(join(workspace, '.uapkg'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await lstat(destination)).isDirectory()).toBe(true);
});

it('shows how force changes the registry source selected for the same version', async () => {
  const old = 'sha256:' + '2'.repeat(64);
  const file = join(workspace, 'uapkg.lock');
  await write(file, {
    lockfileVersion: 1,
    packages: { mesh: { version: '1.0.0', registry: 'default', integrity: old } },
  });
  const original = await readFile(file);
  vi.spyOn(root.installer, 'choosePluginRegistrySource').mockImplementation(
    async (_workspace, _name, _previous, force) => (force ? 'resolved' : 'previous'),
  );
  const json = vi.spyOn(root.json, 'emitSuccess');
  const options = { command: 'link', packageName: 'mesh', checkout, dryRun: true, outputFormat: 'json' } as const;
  for (const force of [false, true]) {
    expect(await withForce(force, () => new LocalPluginCommand(root, options).execute())).toBe(0);
    expect(json.mock.lastCall?.[1]).toMatchObject({
      message: expect.stringContaining(
        force ? 'would record the verified current registry source' : 'would use the verified cached archive',
      ),
      registrySource: { previousIntegrity: old, selected: force ? 'resolved' : 'previous' },
    });
    expect(await readFile(file)).toEqual(original);
  }
});

it('leaves an unfinished host integration transaction intact during a preview', async () => {
  const project = join(workspace, 'uapkg.json');
  const original = await readFile(project);
  const state = join(workspace, '.uapkg', 'state');
  await mkdir(state, { recursive: true });
  const journal = join(state, 'integration-transaction.json');
  await write(journal, { version: 1, pid: 0, changes: [{ file: 'newfile.txt', before: null, after: 'pending edit' }] });
  const txn = await readFile(journal);
  expect(
    await new LocalPluginCommand(root, { command: 'link', packageName: 'mesh', checkout, dryRun: true }).execute(),
  ).toBe(1);
  expect(await readFile(journal)).toEqual(txn);
  expect(await readFile(project)).toEqual(original);
  expect(await readdir(join(workspace, '.uapkg'))).toEqual(['state']);
  expect(await readdir(state)).toEqual(['integration-transaction.json']);
});

it('enables a directly linked descriptor before any ordinary install and retains existing plugins', async () => {
  expect(await link()).toBe(0);
  expect(JSON.parse(await readFile(join(workspace, 'Game.uproject'), 'utf8')).Plugins).toEqual([
    { Name: 'Other', Enabled: true },
    { Name: 'Mesh', Enabled: true },
  ]);
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8')).overrides.mesh).toBe('link:../checkout');
  await expectPluginMount(join(workspace, 'Plugins/uapkg/mesh'), checkout);
  const ledger = await readFile(join(workspace, '.uapkg/integration-ownership.json'), 'utf8');
  expect(JSON.parse(ledger).plugins).toContainEqual(
    expect.objectContaining({ name: 'Mesh', owners: ['dependency/' + '3'.repeat(64) + '/mesh'] }),
  );

  // Removing the declaration manually leaves the physical ownership record available for a safe unlink.
  await write(join(workspace, 'uapkg.json'), manifest);
  const canonical = join(directory, 'upstream');
  await mkdir(canonical);
  await write(join(canonical, 'Mesh.uplugin'), {});
  await write(join(canonical, 'uapkg.json'), plugin);
  vi.spyOn(root.installer, 'withLockedPluginSnapshot').mockImplementation(async (_workspace, lock, name, use) =>
    use(canonical, {
      activationId: 'test',
      packageName: name,
      installedPath: join(workspace, 'Plugins/uapkg/mesh'),
      archivePath: 'test',
      dependencies: [],
      registry: 'default',
      registryId: '3'.repeat(64),
      version: plugin.version,
      integrity: lock.packages[PackageNameSchema.parse(name)].integrity,
    }),
  );
  expect(await new LocalPluginCommand(root, { command: 'unlink', packageName: 'mesh' }).execute()).toBe(0);
  expect((await lstat(join(workspace, 'Plugins/uapkg/mesh'))).isDirectory()).toBe(true);
  expect(await readFile(join(workspace, '.uapkg/integration-ownership.json'), 'utf8')).toBe(ledger);
});

it('preserves unrelated declaration fields and rolls back a missing lock when host activation fails', async () => {
  const extended = {
    ...manifest,
    dependencies: { mesh: { version: '^1.0.0', editorHint: 'keep me' } },
    customProjectField: { x: 3 },
  };
  await write(join(workspace, 'uapkg.json'), extended);
  await rm(join(workspace, 'uapkg.lock'));
  await writeFile(join(workspace, 'Game.uproject'), 'invalid descriptor');
  expect(await link()).toBe(1);
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8'))).toEqual(extended);
  await expect(lstat(join(workspace, 'uapkg.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  await write(join(workspace, 'Game.uproject'), {});
  expect(await link()).toBe(0);
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8'))).toMatchObject(extended);
});

it('detaches a removed dependency, keeps its patch declaration and external edits, and drops its Unreal ownership', async () => {
  expect(await link()).toBe(0);
  await writeFile(join(checkout, 'edited.txt'), 'my changes');
  const patch = { 'mesh@1.0.0': 'patches/mesh.patch' };
  await write(join(workspace, 'uapkg.json'), {
    ...manifest,
    dependencies: {},
    overrides: { mesh: { link: '../checkout' } },
    patchedDependencies: patch,
  });
  const files = await readFile(join(workspace, 'uapkg.json'));
  const host = await readFile(join(workspace, 'Game.uproject'));
  expect(await new LocalPluginCommand(root, { command: 'unlink', packageName: 'mesh', dryRun: true }).execute()).toBe(
    0,
  );
  await expectPluginMount(join(workspace, 'Plugins/uapkg/mesh'), checkout);
  expect(await readFile(join(workspace, 'uapkg.json'))).toEqual(files);
  expect(await readFile(join(workspace, 'Game.uproject'))).toEqual(host);
  const snapshot = vi.spyOn(root.installer, 'withLockedPluginSnapshot');
  const json = vi.spyOn(root.json, 'emitSuccess');
  expect(
    await new LocalPluginCommand(root, { command: 'unlink', packageName: 'mesh', outputFormat: 'json' }).execute(),
  ).toBe(0);
  expect(snapshot).not.toHaveBeenCalled();
  expect(json).toHaveBeenCalledWith(
    'unlink',
    expect.objectContaining({ message: expect.stringContaining('mesh@1.0.0. Run "uapkg patch remove mesh"') }),
    [],
  );
  await expect(lstat(join(workspace, 'Plugins/uapkg/mesh'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(checkout, 'edited.txt'), 'utf8')).toBe('my changes');
  const updated = JSON.parse(await readFile(join(workspace, 'uapkg.json'), 'utf8'));
  expect(updated.overrides).toBeUndefined();
  expect(updated.patchedDependencies).toEqual(patch);
  expect(JSON.parse(await readFile(join(workspace, 'uapkg.lock'), 'utf8'))).toMatchObject({
    lockfileVersion: 1,
    packages: {},
  });
  expect((await root.packageManifest.readLockfile()).ok).toBe(true);
  expect(JSON.parse(await readFile(join(workspace, 'Game.uproject'), 'utf8')).Plugins).toEqual([
    { Name: 'Other', Enabled: true },
  ]);
});

it('keeps the current link and lock if the patch file changes after unlink stages its replacement', async () => {
  expect(await link()).toBe(0);
  const name = PackageNameSchema.parse('mesh');
  const previous = await root.packageManifest.readLockfile();
  const registry = root.registryCore.getOrCreateRegistry('default');
  if (!previous.ok || !registry.ok) throw new Error('Invalid fixture');
  const path = 'mesh.patch';
  const base = patchBase(name, previous.value.packages[name], registry.value.id);
  const text = serializePluginPatch(base, []);
  await writeFile(join(workspace, path), text);
  const original = JSON.stringify({
    ...manifest,
    overrides: { mesh: { link: '../checkout' } },
    patchedDependencies: { 'mesh@1.0.0': path },
  });
  await writeFile(join(workspace, 'uapkg.json'), original);
  const lockBytes = await readFile(join(workspace, 'uapkg.lock'), 'utf8');
  const hostBytes = await readFile(join(workspace, 'Game.uproject'), 'utf8');
  const source = join(directory, 'source');
  await mkdir(source);
  await write(join(source, 'Mesh.uplugin'), {});
  const errors = vi.spyOn(root.diagnostics, 'reportAll');
  vi.spyOn(root.installer, 'withLockedPluginSnapshot').mockImplementation(async (_workspace, lock, id, use) => {
    // Still parseable, but the bytes no longer match the staged snapshot.
    await writeFile(join(workspace, path), text.replace('"version":', '"version": '));
    return use(source, {
      activationId: 'test',
      packageName: id,
      registry: 'default',
      registryId: registry.value.id,
      version: '1.0.0',
      integrity: lock.packages[name].integrity,
      installedPath: join(workspace, 'Plugins/uapkg/mesh'),
      archivePath: 'test',
      dependencies: [],
    });
  });
  expect(await new LocalPluginCommand(root, { command: 'unlink', packageName: name }).execute()).toBe(1);
  expect(errors).toHaveBeenCalledWith([
    expect.objectContaining({ message: expect.stringContaining('changed during unlink') }),
  ]);
  expect(await readFile(join(workspace, 'uapkg.json'), 'utf8')).toBe(original);
  expect(await readFile(join(workspace, 'uapkg.lock'), 'utf8')).toBe(lockBytes);
  expect(await readFile(join(workspace, 'Game.uproject'), 'utf8')).toBe(hostBytes);
  await expectPluginMount(join(workspace, 'Plugins/uapkg/mesh'), checkout);
});

it('rolls back the link and preserves exact game manifest bytes when host descriptor planning fails', async () => {
  await writeFile(join(workspace, 'Game.uproject'), 'invalid descriptor');
  const report = vi.spyOn(root.diagnostics, 'reportAll');
  expect(await link()).toBe(1);
  expect(report.mock.calls[0]?.[0][0]?.message).toContain('Fix the JSON in "Game.uproject" and retry.');
  expect(await readFile(join(workspace, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(manifest));
  await expect(lstat(join(workspace, 'Plugins/uapkg/mesh'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(checkout, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(plugin));
});

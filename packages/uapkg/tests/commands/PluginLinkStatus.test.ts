import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

it.each(['registry', 'git'])('reports actual %s plugin links without repairing the project', async (source) => {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-observe-link-'));
  const project = join(root, 'project');
  const local = join(root, 'Mesh Tools');
  const alternate = join(root, 'Other');
  const installed = join(project, 'Plugins', 'Mesh');
  const manifestPath = join(project, 'uapkg.json');
  const lockPath = join(project, 'uapkg.lock');
  const commit = 'a'.repeat(40);
  const patch = 'patches/mesh.patch';
  const digest = 'sha256:' + 'b'.repeat(64);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    await mkdir(join(project, 'Plugins'), { recursive: true });
    await mkdir(local);
    await mkdir(alternate);
    await writeFile(join(project, 'Host.uproject'), '{}');
    const json = JSON.stringify({
      kind: 'project',
      name: 'host',
      version: '1.0.0',
      dependencies: { mesh: { version: '^1.4.0', path: 'Plugins/Mesh' } },
      overrides: { mesh: { local: '../Mesh Tools' } },
      patchedDependencies: { ['mesh@' + (source === 'git' ? commit : '1.4.2')]: patch },
    });
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        mesh: {
          registry: 'default',
          version: '1.4.2',
          integrity: digest,
          ...(source === 'git' && { git: { commit, url: 'https://example.test/mesh.git', descriptor: 'Mesh' } }),
          patch: {
            path: patch,
            digest,
            binaryDigests: {},
            ...(source === 'registry' && { registryId: 'd'.repeat(64) }),
          },
        },
      },
    });
    await writeFile(manifestPath, json);
    await writeFile(lockPath, lock);
    const status = async () => JSON.parse(await fixtureCli(project, ['patch', 'status', 'mesh', '--json'])).data;
    const list = async () => JSON.parse(await fixtureCli(project, ['list', '--json'])).data.plugins.mesh;
    const initial = await status();
    expect(initial).toMatchObject({
      linked: false,
      suspended: false,
      link: { state: 'missing', installPath: 'Plugins/Mesh' },
    });
    expect(initial.message).toContain('"uapkg link mesh"');
    expect(initial.message).toContain('uapkg unlink mesh');
    expect((await list()).link).toMatchObject({ state: 'missing' });
    await symlink(local, installed, kind);
    expect(await status()).toMatchObject({
      linked: true,
      suspended: true,
      link: { state: 'linked', actual: '../Mesh Tools' },
    });
    expect(await fixtureCli(project, ['list'])).toContain('→ ../Mesh Tools  (saved patch suspended)');
    await unlink(installed);
    await symlink(alternate, installed, kind);
    expect((await status()).link).toMatchObject({ state: 'redirected', actual: '../Other' });
    expect(await fixtureCli(project, ['list'])).toContain(
      'Plugins/Mesh points to "../Other". uapkg.json specifies "../Mesh Tools".',
    );
    await rename(alternate, alternate + '-moved');
    expect((await status()).link).toMatchObject({ state: 'dangling', actual: '../Other' });
    expect((await status()).message).toContain('"uapkg link mesh"');
    await rename(local, local + '-moved');
    expect((await status()).message).toContain('uapkg link mesh <plugin-folder>');
    await unlink(installed);
    await mkdir(installed);
    await writeFile(
      join(installed, 'uapkg.json'),
      JSON.stringify({ kind: 'plugin', version: '1.0.0', name: 'other-mesh' }),
    );
    expect(await list()).toMatchObject({
      link: { state: 'folder', packageName: 'other-mesh' },
      patch: { state: 'saved' },
    });
    expect((await status()).message).toContain('Plugins/Mesh contains a different plugin named "other-mesh".');
    expect(await readFile(lockPath, 'utf8')).toBe(lock);
    expect(await readFile(manifestPath, 'utf8')).toBe(json);
    await expect(readFile(join(project, '.uapkg/state/.gitignore'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

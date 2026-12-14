import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parsePluginPatch, patchHash, serializePluginPatch } from '@uapkg/package-manifest';
import { expect } from 'vite-plus/test';
import { fixtureCli } from './patchedPluginWorkflow.ts';

/** Exercise the CLI, lockfile, live plugin, and installed receipt for both source types. */
export async function verifyPatchInstallOptions(game: string) {
  const run = (args: string[], expected?: number) => fixtureCli(game, args, expected);
  const install = (...flags: string[]) => ['install', '--json', ...flags];
  const assetPath = join(game, 'Plugins', 'uapkg', 'mesh', 'asset.txt');
  const asset = () => readFile(assetPath, 'utf8');
  await run(install());
  const upstream = await asset();
  await writeFile(assetPath, 'game patch\n');
  await run(['patch', 'update', 'mesh']);
  const manifestPath = join(game, 'uapkg.json');
  const manifestText = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);
  const [path] = Object.values(manifest.patchedDependencies as Record<string, string>);
  if (!path) throw new Error('Expected a saved patch for mesh');
  const patchPath = join(game, path);
  const original = await readFile(patchPath, 'utf8');
  const { base, files } = parsePluginPatch(original);
  const lockPath = join(game, 'uapkg.lock');
  const lock = async () => JSON.parse(await readFile(lockPath, 'utf8'));
  const conflictPath = 'Content/missing.uasset';
  const conflict = serializePluginPatch(base, [
    ...files,
    { path: conflictPath, before: patchHash('old'), after: patchHash('new'), binary: true, body: 'bmV3\n' },
  ]);
  await writeFile(patchPath, conflict);
  // Pin the conflicting patch so the frozen install reaches its file-level conflict.
  const pinned = await lock();
  pinned.packages.mesh.patch.digest = patchHash(conflict);
  pinned.packages.mesh.patch.binaryDigests = parsePluginPatch(conflict).binaryDigests;
  await writeFile(lockPath, JSON.stringify(pinned));
  const frozen = await run(install('--frozen'), 1);
  expect(frozen).toContain(conflictPath);
  expect(frozen).not.toMatch(/--ignore-patch-failures|--allow-unused-patches/);
  const rejected = JSON.parse(await run(install('--allow-unused-patches'), 1));
  expect(rejected.diagnostics).toContainEqual(
    expect.objectContaining({ level: 'error', hint: expect.stringContaining('--ignore-patch-failures') }),
  );
  expect(await asset()).toBe('game patch\n');
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = JSON.parse(await run(install('--ignore-patch-failures')));
    expect(result.data.ignoredPatchFailures).toEqual(['mesh']);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        code: 'PROJECT_PATCH_APPLY_SKIPPED',
        message: expect.stringContaining(conflictPath),
      }),
    );
    expect(await asset()).toBe(upstream);
    const installedLock = await lock();
    expect(installedLock.lockfileVersion).toBe(1);
    expect(installedLock.packages.mesh.patch).toBeUndefined();
    expect(JSON.parse(await run(['list', '--json'])).data.plugins.mesh.patch.state).toBe('saved');
    expect(await run(['install'], 1)).toContain('--ignore-patch-failures');
  }
  await run(install('--frozen'), 1);
  expect(await readFile(patchPath, 'utf8')).toBe(conflict);
  expect(await readFile(manifestPath, 'utf8')).toBe(manifestText);

  const oldTarget = base.git ? 'a'.repeat(base.git.commit.length) : '0.6.0';
  const oldBase = base.git ? { ...base, git: { ...base.git, commit: oldTarget } } : { ...base, version: oldTarget };
  const oldSelector = 'mesh@' + oldTarget;
  await writeFile(patchPath, serializePluginPatch(oldBase, files));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, patchedDependencies: { [oldSelector]: path } }));
  const unmatched = JSON.parse(await run(install('--ignore-patch-failures'), 1));
  expect(unmatched.diagnostics).toContainEqual(
    expect.objectContaining({
      level: 'error',
      hint: expect.stringContaining('--allow-unused-patches'),
      data: expect.objectContaining({ selector: oldSelector, path }),
    }),
  );
  expect(await run(install('--frozen'), 1)).not.toMatch(/--ignore-patch-failures|--allow-unused-patches/);
  const unused = JSON.parse(await run(install('--allow-unused-patches')));
  expect(unused.diagnostics).toContainEqual(
    expect.objectContaining({
      level: 'warning',
      code: 'PROJECT_PATCH_UNUSED',
      data: expect.objectContaining({ selector: oldSelector, path }),
    }),
  );
  expect(await asset()).toBe(upstream);
  expect((await lock()).packages.mesh.patch).toBeUndefined();
  expect(await run(['install'], 1)).toContain('--allow-unused-patches');

  await writeFile(manifestPath, manifestText);
  await writeFile(patchPath, 'invalid patch header\n');
  const invalid = await run(install(), 1);
  expect(invalid).toContain('Invalid uapkg patch header');
  expect(invalid).not.toMatch(/--ignore-patch-failures|--allow-unused-patches/);
  await writeFile(patchPath, original);
  await run(install());
  expect((await lock()).packages.mesh.patch.digest).toBe(patchHash(original));
  await run(install('--frozen'));
  expect(await asset()).toBe('game patch\n');
  expect(JSON.parse(await run(['list', '--json'])).data.plugins.mesh.patch.state).toBe('installed');
}

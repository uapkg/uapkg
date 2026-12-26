import { expectPluginMount } from './pluginMount.ts';
import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, symlink, rm, writeFile } from 'node:fs/promises';
import { patchHash } from '@uapkg/package-manifest';
import { verifyPatchReviewAndRemoval } from './patchReviewAndRemoval.ts';
import { basename, dirname, join, relative } from 'node:path';
import { expect, vi } from 'vite-plus/test';
import { UAPKGApplication } from '../../../src/app/UAPKGApplication.ts';
import { UAPKGCommandLineParser } from '../../../src/cli/parsing/UAPKGCommandLineParser.ts';
import { verifyPatchUpdateFeedback } from './patchUpdateFeedback.ts';

export async function fixtureCli(cwd: string, args: string[], expected = 0) {
  const output: string[] = [];
  const capture = (chunk: string | Uint8Array) => {
    output.push(String(chunk));
    return true;
  };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
  try {
    const parsed = await new UAPKGCommandLineParser().parse(['node', 'uapkg', ...args]);
    const result = await new UAPKGApplication().run({ ...parsed, cwd }, args);
    expect(result, args.join(' ') + '\n' + output.join('')).toBe(expected);
    return output.join('');
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

/** Use exactly the same assertions against a registry archive and a real Git checkout. */
export async function patchedPluginRoundTrip(game: string, checkout: string) {
  const file = 'asset.txt';
  const installed = join(game, 'Plugins', 'uapkg', 'mesh');
  const manifestPath = join(game, 'uapkg.json');
  const lockPath = join(game, 'uapkg.lock');
  const upstream = await readFile(join(checkout, file), 'utf8');
  await fixtureCli(game, ['install', '--json']);
  await verifyPatchUpdateFeedback(game, checkout, (args, expected) => fixtureCli(game, args, expected));
  const completeLock = JSON.parse(await readFile(lockPath, 'utf8'));
  const expectedMesh = completeLock.packages.mesh;
  delete completeLock.packages.mesh;
  await writeFile(lockPath, JSON.stringify(completeLock));
  await fixtureCli(game, ['link', 'mesh', checkout, '--json']);
  await expectPluginMount(installed, checkout);
  await fixtureCli(game, ['unlink', 'mesh']);
  expect(JSON.parse(await readFile(lockPath, 'utf8')).packages.mesh).toEqual(expectedMesh);
  expect(await readFile(join(installed, file), 'utf8')).toBe(upstream);
  await writeFile(join(installed, file), 'game patch\n');
  const dirty = JSON.parse(await fixtureCli(game, ['link', 'mesh', checkout, '--json'], 1));
  expect(dirty.diagnostics[0].message).toContain('uapkg patch update mesh');
  expect(dirty.diagnostics[0].message).toContain('--force');
  expect(dirty.diagnostics[0].message).toMatch(/discard/i);
  expect(await fixtureCli(game, ['patch', 'status', 'mesh', '--json'])).toContain(file);
  await fixtureCli(game, ['patch', 'update', 'mesh']);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const patches = Object.values(manifest.patchedDependencies as Record<string, string>);
  expect(patches).toHaveLength(1);
  const relativePatch = patches[0]!;
  const patchPath = join(game, relativePatch);
  const savedPatch = await readFile(patchPath);
  const savedLock = await readFile(lockPath);
  expect(JSON.parse(savedLock.toString()).packages.mesh.patch).toBeDefined();
  const listedMesh = async () => JSON.parse(await fixtureCli(game, ['list', '--json'])).data.plugins.mesh;
  expect((await listedMesh()).patch).toEqual({ path: relativePatch, state: 'installed' });

  // Editing the manifest should restore a managed checkout exactly as unlink does.
  await fixtureCli(game, ['link', 'mesh', checkout, '--json']);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await fixtureCli(game, ['install', '--dry-run', '--json']);
  await expectPluginMount(installed, checkout);
  await fixtureCli(game, ['install', '--json']);
  await expect(lstat(join(installed, '.uapkg-mount.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(installed, file), 'utf8')).toBe('game patch\n');
  expect(await readFile(join(checkout, file), 'utf8')).toBe(upstream);
  expect((await listedMesh()).patch).toEqual({ path: relativePatch, state: 'installed' });

  const secondGame = join(dirname(game), 'clean-game');
  await mkdir(secondGame);
  await cp(manifestPath, join(secondGame, 'uapkg.json'));
  await cp(lockPath, join(secondGame, 'uapkg.lock'));
  await cp(join(game, 'Game.uproject'), join(secondGame, 'Game.uproject'));
  await cp(join(game, 'patches'), join(secondGame, 'patches'), { recursive: true });
  const config = join(game, '.uapkg', 'config.json');
  if (
    await lstat(config).then(
      () => true,
      () => false,
    )
  ) {
    await mkdir(join(secondGame, '.uapkg'));
    await cp(config, join(secondGame, '.uapkg', 'config.json'));
  }
  await fixtureCli(secondGame, ['install', '--frozen', '--json']);
  expect(await readFile(join(secondGame, 'Plugins', 'uapkg', 'mesh', file), 'utf8')).toBe('game patch\n');

  const invocationDir = join(game, 'Source');
  await mkdir(invocationDir);
  const relativeFolder = relative(invocationDir, checkout);
  if (expectedMesh.git?.plain) {
    const missingName = await fixtureCli(invocationDir, ['link', relativeFolder], 1);
    expect(missingName).toContain('uapkg link');
    expect(missingName).toContain('uapkg.json');
    await fixtureCli(invocationDir, ['link', 'mesh', relativeFolder]);
  } else {
    await fixtureCli(invocationDir, ['link', relativeFolder]);
  }
  await expectPluginMount(installed, checkout);
  expect(await listedMesh()).toMatchObject({ link: { state: 'linked' }, patch: { state: 'suspended' } });
  const linked = JSON.parse(await readFile(manifestPath, 'utf8'));
  expect(linked.overrides.mesh.slice(5)).toBe(relative(game, checkout).replaceAll('\\', '/'));
  expect(linked.patchedDependencies).toEqual(manifest.patchedDependencies);
  expect(await readFile(join(installed, file), 'utf8')).toBe(upstream);
  await writeFile(join(checkout, file), 'developer edit\n');
  expect((await listedMesh()).link.needsSync).toBe(true);
  await fixtureCli(game, ['sync', '--json']);
  expect(await readFile(join(installed, file), 'utf8')).toBe('developer edit\n');
  expect((await listedMesh()).link.needsSync).toBeUndefined();
  await rm(installed, { recursive: true });
  const repair = JSON.parse(await fixtureCli(invocationDir, ['link', 'mesh', '--json'])).data;
  expect(repair).toMatchObject({ link: linked.overrides.mesh.slice(5), alreadyLinked: false, patchSuspended: true });
  expect((await fixtureCli(invocationDir, ['link', 'mesh'])).trim()).toBe(
    `mesh is already linked to ${linked.overrides.mesh.slice(5)}. The saved patch is suspended while linked.`,
  );
  await expectPluginMount(installed, checkout);
  expect(await readFile(join(installed, file), 'utf8')).toBe('developer edit\n');
  expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toEqual(linked);
  const alternate = join(dirname(game), 'OtherMeshTools');
  await cp(checkout, alternate, { recursive: true });
  await writeFile(join(alternate, file), 'alternate checkout edit\n');
  const switched = await fixtureCli(game, ['link', 'mesh', '../OtherMeshTools']);
  expect(switched.trim()).toBe('Linked mesh to ../OtherMeshTools. The saved patch is suspended while linked.');
  await expectPluginMount(installed, alternate);
  const alternateManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  expect(alternateManifest.overrides.mesh).toBe('link:../OtherMeshTools');
  expect(await readFile(join(checkout, file), 'utf8')).toBe('developer edit\n');
  expect(await readFile(lockPath)).toEqual(savedLock);
  expect(await readFile(patchPath)).toEqual(savedPatch);
  // A hand-edited link override takes effect on the next install.
  await writeFile(manifestPath, JSON.stringify(linked));
  expect(await fixtureCli(game, ['install', '--json'])).toContain('suspendedPatches');
  await expectPluginMount(installed, checkout);
  expect(await readFile(join(alternate, file), 'utf8')).toBe('alternate checkout edit\n');
  await fixtureCli(game, ['install', '--frozen', '--json'], 1);
  await fixtureCli(game, ['patch', 'update', 'mesh'], 1);
  await writeFile(patchPath, 'damaged patch\n');
  expect(await fixtureCli(game, ['install', '--json'])).toContain('suspendedPatches');
  const broken = JSON.parse(await fixtureCli(game, ['unlink', 'mesh', '--json'], 1));
  expect(broken.diagnostics[0].message).toContain(
    `Cannot read patch file "${relativePatch}". Invalid uapkg patch header.\nUse a .patch file created by uapkg`,
  );
  await expectPluginMount(installed, checkout);
  expect(await readFile(lockPath)).toEqual(savedLock);
  // Both the patch contents and its project-relative path may change before unlink.
  const changedPatch = savedPatch
    .toString()
    .replace(patchHash('game patch\n'), patchHash('updated patch\n'))
    .replace('+game patch', '+updated patch');
  const newPatchPath = 'patches/updated.patch';
  await rename(patchPath, join(game, newPatchPath));
  await writeFile(join(game, newPatchPath), changedPatch);
  alternateManifest.patchedDependencies[Object.keys(alternateManifest.patchedDependencies)[0]!] = newPatchPath;
  await writeFile(manifestPath, JSON.stringify(alternateManifest));
  await fixtureCli(game, ['unlink', 'mesh']);
  expect((await lstat(installed)).isSymbolicLink()).toBe(false);
  expect(await readFile(join(checkout, file), 'utf8')).toBe('developer edit\n');
  expect(await readFile(join(alternate, file), 'utf8')).toBe('alternate checkout edit\n');
  expect(await readFile(join(installed, file), 'utf8')).toBe('updated patch\n');
  expect(await readFile(join(secondGame, 'Plugins', 'uapkg', 'mesh', file), 'utf8')).toBe('game patch\n');
  expect(JSON.parse(await readFile(manifestPath, 'utf8')).overrides?.mesh).toBeUndefined();
  const updatedLock = await readFile(lockPath);
  expect(JSON.parse(updatedLock.toString()).packages.mesh.patch).toMatchObject({
    path: newPatchPath,
    digest: patchHash(changedPatch),
  });
  for (const replacement of ['missing', 'redirected', 'occupied']) {
    await fixtureCli(game, ['link', 'mesh', checkout]);
    await rm(installed, { recursive: true });
    if (replacement === 'redirected')
      await symlink(alternate, installed, process.platform === 'win32' ? 'junction' : 'dir');
    if (replacement === 'occupied') {
      await mkdir(installed);
      await writeFile(join(installed, 'my-file.txt'), 'unowned replacement');
      expect(await fixtureCli(game, ['unlink', 'mesh'], 1)).toContain('--force');
      const forced = JSON.parse(await fixtureCli(game, ['--force', 'unlink', 'mesh', '--json']));
      expect(await readFile(join(game, forced.data.preservedPaths[0], 'my-file.txt'), 'utf8')).toBe(
        'unowned replacement',
      );
    } else {
      await fixtureCli(game, ['unlink', 'mesh']);
    }
    expect(await readFile(join(installed, file), 'utf8')).toBe('updated patch\n');
    expect(await readFile(join(checkout, file), 'utf8')).toBe('developer edit\n');
    expect(await readFile(join(alternate, file), 'utf8')).toBe('alternate checkout edit\n');
  }
  expect(await fixtureCli(game, ['unlink', 'mesh'])).toContain('already unlinked');
  await fixtureCli(game, ['install', '--frozen', '--json']);
  expect(await readFile(lockPath)).toEqual(updatedLock);
  expect(await readFile(join(game, newPatchPath), 'utf8')).toBe(changedPatch);
  const otherManifest = JSON.parse(await readFile(join(secondGame, 'uapkg.json'), 'utf8'));
  delete otherManifest.patchedDependencies;
  await writeFile(join(secondGame, 'uapkg.json'), JSON.stringify(otherManifest));
  await fixtureCli(secondGame, ['install', '--json']);
  expect(await readFile(join(secondGame, 'Plugins', 'uapkg', 'mesh', file), 'utf8')).toBe(upstream);
  expect(await readFile(join(installed, file), 'utf8')).toBe('updated patch\n');

  // Only the unowned replacement from the earlier forced unlink should be kept.
  const preservedDir = join(game, '.uapkg', 'preserved');
  const keptBefore = await readdir(preservedDir);
  expect(keptBefore).toContain('.gitignore');
  expect(keptBefore.filter((entry) => entry !== '.gitignore')).toHaveLength(1);
  await writeFile(join(installed, file), 'discard this installed edit\n');
  const forcedLink = JSON.parse(await fixtureCli(game, ['link', 'mesh', checkout, '--force', '--json']));
  expect(forcedLink.data.preservedPaths ?? []).toEqual([]);
  await expectPluginMount(installed, checkout);
  expect(await readFile(join(checkout, file), 'utf8')).toBe('developer edit\n');
  await fixtureCli(game, ['unlink', 'mesh']);
  expect(await readFile(join(installed, file), 'utf8')).toBe('updated patch\n');

  const withLocal = JSON.parse(await readFile(manifestPath, 'utf8'));
  withLocal.overrides = { mesh: { link: relative(game, checkout).replaceAll('\\', '/') } };
  // The user can declare a link without having switched the installed folder yet.
  await writeFile(manifestPath, JSON.stringify(withLocal));
  await writeFile(join(installed, file), 'discard this edit during unlink\n');
  const forcedUnlink = JSON.parse(await fixtureCli(game, ['unlink', 'mesh', '--force', '--json']));
  expect(forcedUnlink.data.preservedPaths ?? []).toEqual([]);
  expect(await readFile(join(installed, file), 'utf8')).toBe('updated patch\n');

  await writeFile(manifestPath, JSON.stringify(withLocal));
  await writeFile(join(installed, file), 'unsaved project edit\n');
  for (const force of [false, true]) {
    const result = JSON.parse(
      await fixtureCli(game, ['install', '--dry-run', '--json', ...(force ? ['--force'] : [])], force ? 0 : 1),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining(file),
        data: expect.objectContaining({ requiresForce: true, dryRun: true }),
      }),
    );
    expect(await readFile(join(installed, file), 'utf8')).toBe('unsaved project edit\n');
    expect(await readFile(lockPath)).toEqual(updatedLock);
  }
  const forcedInstall = JSON.parse(await fixtureCli(game, ['install', '--force', '--json']));
  expect(forcedInstall.data.preservedPaths ?? []).toEqual([]);
  await expectPluginMount(installed, checkout);
  await fixtureCli(game, ['unlink', 'mesh']);
  expect(await readFile(join(installed, file), 'utf8')).toBe('updated patch\n');
  expect(await readFile(join(checkout, file), 'utf8')).toBe('developer edit\n');
  expect(await readFile(join(game, newPatchPath), 'utf8')).toBe(changedPatch);
  expect(await readFile(lockPath)).toEqual(updatedLock);
  expect(await readdir(preservedDir)).toEqual(keptBefore);
  await replacementPluginSwitches(game, checkout);
  await verifyPatchReviewAndRemoval(game, checkout, upstream, (args, expected) => fixtureCli(game, args, expected));

  execFileSync('git', ['init', '--quiet', '--template='], { cwd: game });
  execFileSync('git', ['add', '--force', '--', 'Plugins/uapkg/mesh/asset.txt'], { cwd: game });
  const gitIndex = await readFile(join(game, '.git/index'));
  const link = ['link', 'mesh', checkout];
  for (const args of [[...link, '--dry-run'], link]) {
    const output = await fixtureCli(game, args);
    expect(output).toContain('Git tracks 1 file');
    expect(output).toContain('uapkg unlink mesh');
    expect(await readFile(join(game, '.git/index'))).toEqual(gitIndex);
  }
  await fixtureCli(game, ['unlink', 'mesh']);
}

/** Exercise both commands with the same saved patch but a fresh physical directory in the install slot. */
export async function replacementPluginSwitches(game: string, checkout: string) {
  const installed = join(game, 'Plugins', 'uapkg', 'mesh');
  const samples = await mkdtemp(join(dirname(game), 'replacement-'));
  const original = join(samples, 'patched-mesh');
  await cp(installed, original, { recursive: true });
  const lockPath = join(game, 'uapkg.lock');
  const lock = await readFile(lockPath);
  const mesh = JSON.parse(lock.toString()).packages.mesh;
  const patchPath = join(game, mesh.patch.path);
  const patch = await readFile(patchPath);
  const patchedAsset = await readFile(join(installed, 'asset.txt'), 'utf8');
  const externalAsset = await readFile(join(checkout, 'asset.txt'), 'utf8');
  const preservedDir = join(game, '.uapkg', 'preserved');
  const preservedEntries = () =>
    readdir(preservedDir)
      .then((entries) => entries.filter((entry) => entry !== '.gitignore'))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
  const copies = mesh.git?.plain ? ['same', 'different', 'edited-plain'] : ['same', 'different'];
  for (const action of ['link', 'unlink']) {
    for (const copy of copies) {
      if (action === 'unlink') {
        await fixtureCli(game, ['link', 'mesh', checkout]);
        await rm(installed, { recursive: true });
      } else {
        // Keep the original alive to ensure the filesystem cannot reuse its identity.
        await rename(installed, join(samples, action + '-' + copy));
      }
      await cp(original, installed, { recursive: true });
      if (copy === 'different') {
        // A different package can use the same descriptor filename as Mesh.
        await writeFile(
          join(installed, 'uapkg.json'),
          JSON.stringify({ kind: 'plugin', name: 'other-mesh', version: '1.0.0' }),
        );
      }
      if (!mesh.git?.plain || copy !== 'same')
        await writeFile(join(installed, 'asset.txt'), action + '-' + copy + ' edits');
      const replacementAsset = await readFile(join(installed, 'asset.txt'), 'utf8');
      const before = await preservedEntries();
      const command = action === 'link' ? [action, 'mesh', checkout] : [action, 'mesh'];
      const firstPreview = JSON.parse(await fixtureCli(game, [...command, '--dry-run', '--json'], 1));
      const explanation = firstPreview.diagnostics[0].message;
      expect(explanation).toContain(copy === 'same' ? 'asset.txt' : '.uapkg/preserved/');
      if (copy === 'different') expect(explanation).toContain('other-mesh');
      const refused = JSON.parse(await fixtureCli(game, [...command, '--json'], 1));
      expect(refused.diagnostics[0].message).toContain('--force');
      expect(refused.diagnostics[0].message).toContain(
        copy === 'same'
          ? 'discard this copy'
          : copy === 'different'
            ? 'keep other-mesh in .uapkg/preserved/'
            : 'keep it in .uapkg/preserved',
      );
      if (copy === 'different') {
        expect(refused.diagnostics[0].message).toContain('contains a different plugin named "other-mesh"');
        expect(refused.diagnostics[0].message).toContain(action === 'link' ? 'and link mesh to' : 'and install mesh@');
      }
      expect(await readFile(join(installed, 'asset.txt'), 'utf8')).toBe(replacementAsset);
      const preview = JSON.parse(await fixtureCli(game, [...command, '--dry-run', '--force', '--json'])).data;
      expect(preview.dryRun).toBe(true);
      expect(preview.message).toContain(mesh.patch.path);
      const effect = preview.effects.find(
        (item: { action: string }) => item.action === (copy === 'same' ? 'discard-copy' : 'preserve'),
      );
      expect(effect).toMatchObject({ path: 'Plugins/uapkg/mesh' });
      expect(await preservedEntries()).toEqual(before);
      expect(await readFile(join(installed, 'asset.txt'), 'utf8')).toBe(replacementAsset);
      expect(await readFile(lockPath)).toEqual(lock);
      const result = JSON.parse(await fixtureCli(game, [...command, '--force', '--json']));
      const kept = result.data.preservedPaths ?? [];
      const after = await preservedEntries();
      if (copy === 'same') {
        expect(kept).toEqual([]);
        expect(new Set(after)).toEqual(new Set(before));
      } else {
        expect(kept).toHaveLength(1);
        expect(kept[0]).toBe(effect.destination);
        expect(new Set(after)).toEqual(new Set([...before, basename(kept[0])]));
        expect(await readFile(join(game, kept[0], 'asset.txt'), 'utf8')).toBe(replacementAsset);
        if (copy === 'different') {
          expect(result.data.message).toContain('Kept other-mesh at ' + kept[0]);
          expect(result.data.preserved).toEqual([{ path: kept[0], packageName: 'other-mesh' }]);
          expect(JSON.parse(await readFile(join(game, kept[0], 'uapkg.json'), 'utf8')).name).toBe('other-mesh');
        }
      }
      if (action === 'link') {
        await expectPluginMount(installed, checkout);
        await fixtureCli(game, ['unlink', 'mesh']);
      }
      expect((await lstat(installed)).isSymbolicLink()).toBe(false);
      expect(await readFile(join(installed, 'asset.txt'), 'utf8')).toBe(patchedAsset);
      expect(await readFile(join(checkout, 'asset.txt'), 'utf8')).toBe(externalAsset);
      expect(await readFile(lockPath)).toEqual(lock);
      expect(await readFile(patchPath)).toEqual(patch);
    }
  }
}

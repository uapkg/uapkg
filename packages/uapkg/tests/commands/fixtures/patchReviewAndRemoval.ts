import { expectPluginMount } from './pluginMount.ts';
import { cp, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vite-plus/test';

export async function verifyPatchReviewAndRemoval(
  project: string,
  sibling: string,
  original: string,
  run: (args: string[], expected?: number) => Promise<string>,
) {
  const installed = join(project, 'Plugins', 'uapkg', 'mesh');
  const text = join(installed, 'asset.txt');
  const binaryPath = 'Content/Test.uasset';
  const bytes = Buffer.from([0, 10, 255, 0, 1, 2, 3, 4, 5]);
  const uri = join(project, 'uapkg.json');
  const lock = join(project, 'uapkg.lock');
  await mkdir(join(installed, 'Content'), { recursive: true });
  await writeFile(join(installed, binaryPath), bytes);
  await run(['patch', 'update', 'mesh', '--binary']);
  const manifest = await readFile(uri);
  const locked = await readFile(lock);
  const { path: savedFile } = JSON.parse(locked.toString()).packages.mesh.patch;
  const saved = await readFile(join(project, savedFile));
  const show = ['patch', 'show', 'mesh'];
  const remove = ['patch', 'remove', 'mesh'];
  await writeFile(text, 'extra unsaved edit\n');
  const unsaved = await run(['patch', 'status', 'mesh', '--diff']);
  expect(unsaved).toContain('-updated patch');
  expect(unsaved).toContain('+extra unsaved edit');
  expect(unsaved).not.toContain(bytes.toString('base64'));
  expect(await readFile(join(project, savedFile))).toEqual(saved);
  const shown = await run(show);
  expect(shown).toContain('+updated patch');
  expect(shown).toContain('added Content/Test.uasset (binary)');
  expect(shown).not.toContain('extra unsaved edit');
  expect(shown).not.toContain(bytes.toString('base64'));
  const review = JSON.parse(await run([...show, '--json'])).data;
  expect(review.patches[0].files).toContainEqual({ change: 'added', binary: true, path: binaryPath });
  expect(await run(remove, 1)).toContain('asset.txt');
  expect(await readFile(text, 'utf8')).toBe('extra unsaved edit\n');
  expect(await readFile(uri)).toEqual(manifest);
  expect(await readFile(lock)).toEqual(locked);
  expect(await readFile(join(project, savedFile))).toEqual(saved);
  const personal = join(installed, 'personal.txt');
  await writeFile(personal, 'keep this file\n');
  const changedManifest = JSON.parse(manifest.toString());
  const previousOverrides = changedManifest.overrides;
  changedManifest.overrides = { ...previousOverrides, mesh: { version: '*', path: 'Plugins/NewMesh' } };
  await writeFile(uri, JSON.stringify(changedManifest));
  const blockedPreview = await run([...remove, '--dry-run'], 1);
  expect(blockedPreview).toContain('asset.txt');
  expect(blockedPreview).toMatch(/discard/i);
  const preview = await run([...remove, '--force', '--dry-run']);
  expect(preview).toContain('original contents in Plugins/uapkg/mesh');
  expect(preview).toContain('Would discard unsaved edits in Plugins/uapkg/mesh:\n  asset.txt');
  expect(preview).not.toContain('personal.txt');
  expect(preview).not.toContain(binaryPath);
  expect(JSON.parse(await run([...remove, '--force', '--dry-run', '--json'])).data.discardedEdits).toEqual([
    'asset.txt',
  ]);
  expect(await readFile(lock)).toEqual(locked);
  expect(await readFile(text, 'utf8')).toBe('extra unsaved edit\n');
  // A different physical copy at the original path has no ownership of the saved patch.
  const prior = join(project, 'original-mesh');
  await rename(installed, prior);
  await cp(prior, installed, { recursive: true });
  await run([...remove, '--force'], 1);
  expect(await readFile(text, 'utf8')).toBe('extra unsaved edit\n');
  expect(await readFile(lock)).toEqual(locked);
  await rm(installed, { recursive: true });
  await rename(prior, installed);
  const newPath = join(project, 'Plugins', 'NewMesh');
  const siblingBefore = await readFile(join(sibling, 'asset.txt'));
  await symlink(sibling, newPath, process.platform === 'win32' ? 'junction' : 'dir');
  const removed = await run([...remove, '--force']);
  expect(removed).toContain('original contents in Plugins/uapkg/mesh');
  expect(await realpath(newPath)).toBe(await realpath(sibling));
  expect(await readFile(join(sibling, 'asset.txt'))).toEqual(siblingBefore);
  await unlink(newPath);
  const unpatched = JSON.parse(await readFile(uri, 'utf8'));
  expect(unpatched.overrides).toEqual(changedManifest.overrides);
  unpatched.overrides = previousOverrides;
  await writeFile(uri, JSON.stringify(unpatched));
  expect(await readFile(text, 'utf8')).toBe(original);
  expect(await readFile(personal, 'utf8')).toBe('keep this file\n');
  await expect(readFile(join(installed, binaryPath))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(project, savedFile))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse((await readFile(lock)).toString()).packages.mesh.patch).toBeUndefined();
  expect(await run(show)).toContain('No saved project patch');
  await run(remove);
  await unlink(personal);

  await writeFile(text, 'saved while installed\n');
  await mkdir(join(installed, 'Content'), { recursive: true });
  await writeFile(join(installed, binaryPath), bytes);
  await run(['patch', 'update', 'mesh', '--binary']);
  const removeAsset = [...remove, '--include', 'Content\\**\\*.uasset'];
  const firstLock = await readFile(lock);
  const safePreview = JSON.parse(await run([...removeAsset, '--dry-run', '--json'])).data;
  expect(safePreview).toMatchObject({ removedPaths: [binaryPath], remainingPaths: ['asset.txt'] });
  const unsavedAsset = Buffer.from([0, 123, 45]);
  await writeFile(join(installed, binaryPath), unsavedAsset);
  expect(await run([...removeAsset, '--dry-run'], 1)).toContain(binaryPath);
  const forcePreview = JSON.parse(await run([...removeAsset, '--force', '--dry-run', '--json'])).data;
  expect(forcePreview.discardedEdits).toEqual([binaryPath]);
  expect(await readFile(join(installed, binaryPath))).toEqual(unsavedAsset);
  expect(await readFile(lock)).toEqual(firstLock);
  await run([...removeAsset, '--force']);
  await expect(readFile(join(installed, binaryPath))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(text, 'utf8')).toBe('saved while installed\n');
  expect(JSON.parse(await run([...show, '--json'])).data.patches[0].files.map((f: { path: string }) => f.path)).toEqual(
    ['asset.txt'],
  );
  await run(['install', '--frozen', '--json']);

  // Drop the same entry from a suspended patch. The sibling folder has its own copy.
  await mkdir(join(installed, 'Content'), { recursive: true });
  await writeFile(join(installed, binaryPath), bytes);
  await run(['patch', 'update', 'mesh', '--binary']);
  await run(['link', 'mesh', sibling]);
  const siblingAsset = await readFile(join(sibling, 'asset.txt'));
  await mkdir(join(sibling, 'Content'), { recursive: true });
  await writeFile(join(sibling, binaryPath), unsavedAsset);
  await run([...remove, '--exclude', 'asset.txt']);
  await expectPluginMount(installed, sibling);
  expect(await readFile(join(sibling, binaryPath))).toEqual(unsavedAsset);
  expect(await run(show)).toContain('+saved while installed');
  await run(['unlink', 'mesh']);
  expect(await readFile(text, 'utf8')).toBe('saved while installed\n');
  await expect(readFile(join(installed, binaryPath))).rejects.toMatchObject({ code: 'ENOENT' });
  await run(['link', 'mesh', sibling]);
  await run([...remove, '--include', 'asset.txt']);
  await expectPluginMount(installed, sibling);
  expect(await readFile(join(sibling, 'asset.txt'))).toEqual(siblingAsset);
  expect(JSON.parse(await readFile(uri, 'utf8')).patchedDependencies).toBeUndefined();
  expect(JSON.parse(await readFile(lock, 'utf8')).packages.mesh.patch).toBeUndefined();
  await run(['unlink', 'mesh']);
  expect(await readFile(text, 'utf8')).toBe(original);
  await run(['install', '--frozen', '--json']);
}

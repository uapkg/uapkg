import { expectPluginMount } from './pluginMount.ts';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vite-plus/test';

export async function verifyPatchUpdateFeedback(
  game: string,
  checkout: string,
  run: (args: string[], expected?: number) => Promise<string>,
) {
  const plugin = join(game, 'Plugins', 'uapkg', 'mesh');
  const asset = 'Content/Mesh detail.uasset';
  const retry = `uapkg patch update mesh --include "${asset}" --binary`;
  const lockPath = join(game, 'uapkg.lock');
  const originalLock = await readFile(lockPath);
  await mkdir(join(plugin, 'Content'), { recursive: true });
  await writeFile(join(plugin, asset), Buffer.from([0, 1, 2]));
  const update = ['patch', 'update', 'mesh'];
  const skipped = await run(update);
  expect(skipped).toContain('No changes were saved. Skipped 1 binary file.');
  expect(skipped).toContain(retry);
  expect(await readFile(lockPath)).toEqual(originalLock);

  const text = 'Source/feedback.cpp';
  await mkdir(join(plugin, 'Source'), { recursive: true });
  await writeFile(join(plugin, text), 'new text\n');
  const defaultPath = JSON.parse(await run([...update, '--dry-run', '--json'])).data.path as string;
  await mkdir(join(game, 'patches'), { recursive: true });
  await writeFile(join(game, defaultPath), 'unrelated project file\n');
  const preview = JSON.parse(await run([...update, '--dry-run', '--json'])).data;
  expect(preview).toMatchObject({
    path: defaultPath.replace(/\.patch$/, '-2.patch'),
    outcome: 'save',
    selectedCount: 1,
    skippedCount: 1,
    saved: false,
    dryRun: true,
    retryCommand: 'uapkg patch update mesh --binary --dry-run',
  });
  expect(preview.message).toContain(`Would save 1 change to ${preview.path}. Would skip 1 binary file.`);
  expect(preview.message).toContain(defaultPath);
  expect(await readFile(lockPath)).toEqual(originalLock);
  const filtered = JSON.parse(
    await run([...update, '--include', asset, '--include', text, '--dry-run', '--json']),
  ).data;
  expect(filtered.retryCommand).toBe(
    `uapkg patch update mesh --include "${asset}" --include ${text} --binary --dry-run`,
  );
  const expanded = JSON.parse(await run([...update, '--binary', '--dry-run', '--json'])).data;
  expect(expanded.changes.filter((change: { selected: boolean }) => change.selected)).toHaveLength(2);
  expect(expanded.changes.find((change: { path: string }) => change.path === asset).patchBytes).toBeGreaterThan(3);
  const partial = await run(update);
  expect(partial).toContain(`Saved 1 change to ${preview.path}. Skipped 1 binary file.`);
  expect(partial).toContain(retry);
  expect(await readFile(join(game, preview.path), 'utf8')).not.toContain(asset);
  const excludedAsset = 'Content/Generated/Scratch.uasset';
  await mkdir(join(plugin, 'Content/Generated'));
  await writeFile(join(plugin, excludedAsset), Buffer.from([0, 255]));
  const selection = ['--exclude', 'Content\\Generated', '--binary', '--json'];
  const byPattern = JSON.parse(
    await run([...update, '--include', 'Content\\**\\*.uasset', ...selection, '--dry-run']),
  ).data;
  expect(byPattern.changes.filter((change: { selected: boolean }) => change.selected)).toEqual([
    expect.objectContaining({ path: asset }),
  ]);
  const complete = JSON.parse(await run([...update, '--include', 'Content', ...selection])).data;
  expect(complete).toMatchObject({ selectedCount: 1, skippedCount: 1, saved: true, outcome: 'save' });
  expect(await readFile(join(game, preview.path), 'utf8')).toContain(asset);
  expect(await readFile(join(game, preview.path), 'utf8')).not.toContain(excludedAsset);
  await unlink(join(plugin, excludedAsset));
  expect(expanded.estimatedPatchBytes).toBe((await readFile(join(game, preview.path))).length);
  expect(await run(update)).toContain('No unsaved changes for mesh.');

  await Promise.all([unlink(join(plugin, asset)), unlink(join(plugin, text))]);
  expect(await run([...update, '--binary', '--dry-run'])).toContain('Would remove ' + preview.path);
  expect(await run([...update, '--binary'])).toContain('Removed ' + preview.path);
  await expect(readFile(join(game, preview.path))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(game, defaultPath), 'utf8')).toBe('unrelated project file\n');
  await unlink(join(game, defaultPath));
  expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(JSON.parse(originalLock.toString()));

  const compiled = ['Binaries/output.dll', 'Intermediate/Build/output.obj'];
  await mkdir(join(plugin, 'Binaries'), { recursive: true });
  await mkdir(join(plugin, 'Intermediate', 'Build'), { recursive: true });
  for (const file of compiled) await writeFile(join(plugin, file), Buffer.from([0, 1]));
  await writeFile(join(plugin, text), 'tested after building\n');
  const status = ['patch', 'status', 'mesh'];
  const grouped = '2 generated or editor files in Binaries/, Intermediate/';
  for (const args of [status, [...update, '--dry-run']]) {
    const output = await run(args);
    expect(output).toContain(text);
    expect(output).toContain(grouped);
    for (const file of compiled) expect(output).not.toContain(file);
  }
  const changes = JSON.parse(await run([...status, '--json'])).data.changes;
  for (const path of compiled)
    expect(changes).toContainEqual(expect.objectContaining({ path, selected: false, generated: true }));

  const link = ['link', 'mesh', checkout];
  const refusal = (await run(link, 1)).replace(/\s+/g, ' ');
  expect(refusal).toContain(text);
  expect(refusal).toContain(grouped);
  expect(refusal).toContain('uapkg patch update mesh');
  expect(refusal).not.toContain('--include');
  expect(await run(update)).toContain(grouped);
  const generatedOnly = (await run(link, 1)).replace(/\s+/g, ' ');
  expect(generatedOnly).toContain(grouped);
  expect(generatedOnly).toContain('--force');
  expect(generatedOnly).not.toContain('uapkg patch update');
  const beforeSwitch = await readFile(lockPath);
  const previewSwitch = JSON.parse(await run([...link, '--force', '--dry-run', '--json'])).data;
  expect(previewSwitch.dryRun).toBe(true);
  expect(previewSwitch.effects).toContainEqual(
    expect.objectContaining({ action: 'discard-edits', files: expect.arrayContaining(compiled) }),
  );
  expect(await readFile(lockPath)).toEqual(beforeSwitch);
  for (const file of compiled) expect(await readFile(join(plugin, file))).toEqual(Buffer.from([0, 1]));
  await run([...link, '--force']);
  await expectPluginMount(plugin, checkout);
  await run(['unlink', 'mesh']);
  expect(await readFile(join(plugin, text), 'utf8')).toBe('tested after building\n');
  for (const file of compiled) await expect(readFile(join(plugin, file))).rejects.toMatchObject({ code: 'ENOENT' });
  await unlink(join(plugin, text));
  await run(update);
  await mkdir(join(plugin, 'Intermediate', 'empty'), { recursive: true });
  await run(link);
  await run(['unlink', 'mesh']);
  expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(JSON.parse(originalLock.toString()));
}

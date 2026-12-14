import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { LockfileReader, ManifestReader, patchHash } from '@uapkg/package-manifest';
import type { VerifiedRelease } from '@uapkg/installer';
import { withForce } from '@uapkg/common';
import { PatchCommand } from '../../src/commands/PatchCommand.ts';
import { JsonReporter } from '../../src/reporting/JsonReporter.ts';
import type { CompositionRoot } from '../../src/app/CompositionRoot.ts';

let game: string;
let work: string;
let pristine: string;
let root: CompositionRoot;
const name = '@team/test';
const record = vi.fn<(...args: unknown[]) => Promise<void>>();
const output = vi.fn<(text: string) => void>();
beforeEach(async () => {
  game = await mkdtemp(join(tmpdir(), 'uapkg-patch-command-'));
  work = join(game, 'Plugins', 'uapkg', '@team', 'test');
  pristine = join(game, 'pristine');
  for (const directory of [work, pristine]) {
    await mkdir(join(directory, 'Source'), { recursive: true });
    await writeFile(join(directory, 'Source', 'file.cpp'), 'one\n');
    await writeFile(join(directory, 'Source', 'unsaved.cpp'), 'upstream\n');
  }
  const integrity = patchHash('upstream archive');
  await writeFile(
    join(game, 'uapkg.json'),
    JSON.stringify({ kind: 'project', name: 'game', version: '1.0.0', dependencies: { [name]: '1.0.0' } }),
  );
  await writeFile(
    join(game, 'uapkg.lock'),
    JSON.stringify({ lockfileVersion: 1, packages: { [name]: { registry: 'default', version: '1.0.0', integrity } } }),
  );
  record.mockReset();
  output.mockClear();
  record.mockResolvedValue(undefined);
  root = {
    cwd: game,
    json: new JsonReporter({ write: output, writeLine: output }),
    diagnostics: { reportAll: vi.fn() },
    packageManifest: {
      readManifest: () => new ManifestReader().read(game),
      readLockfile: () => new LockfileReader().readRequired(game),
    },
    installer: {
      getVerifiedRelease: async () => ({ registryId: 'a'.repeat(64), installedPath: work }),
      withVerifiedSnapshot: async (_release: VerifiedRelease, fn: (path: string) => Promise<unknown>) => {
        const temp = await mkdtemp(join(game, 'staging-'));
        try {
          await cp(pristine, temp, { recursive: true });
          return await fn(temp);
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      },
      recordCapturedPatch: record,
      getInstalledFiles: async () => record.mock.calls.at(-1)?.[3],
    },
  } as unknown as CompositionRoot;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(game, { recursive: true, force: true });
});
const options = { action: 'update', packageName: name, include: ['Source/file.cpp'], json: true } as const;
async function update(dryRun = false) {
  return new PatchCommand(root, { ...options, dryRun }).execute();
}
const project = () => readFile(join(game, 'uapkg.json'), 'utf8');
const locked = () => readFile(join(game, 'uapkg.lock'), 'utf8');
function failureMessage(): string {
  const envelope = JSON.parse(output.mock.calls.at(-1)![0]);
  expect(envelope).toMatchObject({ status: 'error', command: 'patch', diagnostics: [{ code: 'PLUGIN_PATCH_FAILED' }] });
  return envelope.diagnostics[0].message;
}
describe('patch command', () => {
  it('reports a filter matching zero changed files in status and patch previews', async () => {
    await writeFile(join(work, 'Source/file.cpp'), 'new edit');
    const selection = { ...options, include: ['Source\\**\\*.cpp'], exclude: ['Source/not-edited*'] };
    const stdout = vi.spyOn(process.stdout, 'write');
    expect(await new PatchCommand(root, { ...selection, action: 'status', json: false }).execute()).toBe(0);
    expect(stdout).toHaveBeenCalledWith(
      expect.stringContaining('--exclude "Source/not-edited*" matched no changed files.'),
    );
    expect(await new PatchCommand(root, { ...selection, dryRun: true }).execute()).toBe(0);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).data).toMatchObject({
      selectedCount: 1,
      unmatchedFilters: [{ option: 'exclude', path: 'Source/not-edited*' }],
    });
  });
  it('diffs selected unsaved text against the saved installation without changing any project files', async () => {
    const source = join(work, 'Source/file.cpp');
    await writeFile(source, 'saved fix\n');
    expect(await update()).toBe(0);
    const manifest = await project();
    const lock = await locked();
    const file = join(game, JSON.parse(manifest).patchedDependencies[name + '@1.0.0']);
    const patch = await readFile(file);
    const review = { action: 'status', packageName: name, diff: true } as const;
    await writeFile(source, 'additional edit\u009b\n');
    await rm(join(work, 'Source/unsaved.cpp'));
    await writeFile(join(work, 'Source/added.cpp'), 'new file\n');
    await writeFile(join(work, 'Source/data.uasset'), Buffer.from([0, 1, 2, 255]));
    expect(await new PatchCommand(root, { ...review, json: true, binary: true }).execute()).toBe(0);
    const changes = JSON.parse(output.mock.calls.at(-1)![0]).data.changes;
    expect(changes).toContainEqual(
      expect.objectContaining({
        path: 'Source/file.cpp',
        diff: expect.stringContaining('-saved fix\n+additional edit\u009b\n'),
      }),
    );
    expect(changes).toContainEqual(
      expect.objectContaining({ path: 'Source/added.cpp', diff: expect.stringContaining('--- /dev/null') }),
    );
    expect(changes).toContainEqual(
      expect.objectContaining({ path: 'Source/unsaved.cpp', diff: expect.stringContaining('+++ /dev/null') }),
    );
    expect(changes.find((item: { binary: boolean }) => item.binary)).not.toHaveProperty('diff');
    const stdout = vi.spyOn(process.stdout, 'write');
    stdout.mockClear();
    expect(await new PatchCommand(root, { ...review, include: ['Source/file.cpp'] }).execute()).toBe(0);
    const human = stdout.mock.calls.map(([chunk]) => chunk).join('');
    expect(human).toContain('-saved fix\n+additional edit\\x9b\n');
    expect(human).not.toMatch(/\u009b|diff --git a\/Source\/(?:added|unsaved)\.cpp/);
    expect(await project()).toBe(manifest);
    expect(await locked()).toBe(lock);
    expect(await readFile(file)).toEqual(patch);
    expect(await readFile(source, 'utf8')).toBe('additional edit\u009b\n');
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('shows the full diff on the terminal and when redirected', async () => {
    const review = { action: 'status', packageName: name, diff: true } as const;
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const tail = 'end of the long diff';
    await writeFile(join(work, 'Source/file.cpp'), 'content\n'.repeat(4500) + tail);
    try {
      const stdout = vi.spyOn(process.stdout, 'write');
      for (const terminal of [true, false]) {
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: terminal });
        stdout.mockClear();
        expect(await new PatchCommand(root, review).execute()).toBe(0);
        const human = stdout.mock.calls.map(([chunk]) => chunk).join('');
        expect(human).toContain(tail);
      }
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, 'isTTY', descriptor);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
    }
  });
  it('previews the Git attributes edit on the first save and omits it once the rule is present', async () => {
    execFileSync('git', ['init', '--quiet', '--template='], { cwd: game, windowsHide: true });
    await writeFile(join(work, 'Source/file.cpp'), 'first edit');
    expect(await update(true)).toBe(0);
    const preview = JSON.parse(output.mock.calls.at(-1)![0]).data;
    expect(preview.gitAttributes).toBe('.gitattributes');
    expect(preview.message).toContain("Would update .gitattributes to keep the patch's line endings.");
    await expect(readFile(join(game, '.gitattributes'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await update()).toBe(0);
    expect(await readFile(join(game, '.gitattributes'), 'utf8')).toContain(preview.path + ' -text');
    await writeFile(join(work, 'Source/file.cpp'), 'second edit');
    expect(await update(true)).toBe(0);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).data).not.toHaveProperty('gitAttributes');
  });
  it('previews and saves to the first free patch filename, including when another package reserves a missing path', async () => {
    await writeFile(join(work, 'Source/file.cpp'), 'first edit');
    const base = 'patches/@team+test@1.0.0';
    await mkdir(join(game, base + '-2.patch'), { recursive: true });
    await writeFile(join(game, base + '.patch'), 'belongs to someone else');
    const manifest = JSON.parse(await project());
    manifest.patchedDependencies = { 'terrain@1.0.0': base + '-3.patch' };
    await writeFile(join(game, 'uapkg.json'), JSON.stringify(manifest));
    const lock = JSON.parse(await locked());
    lock.lockfileVersion = 3;
    lock.packages.rocks = {
      ...lock.packages[name],
      patch: {
        path: base.toUpperCase() + '-4.patch',
        digest: patchHash('rocks'),
        registryId: 'a'.repeat(64),
        binaryDigests: {},
      },
    };
    await writeFile(join(game, 'uapkg.lock'), JSON.stringify(lock));

    const chosen = base + '-5.patch';
    const stdout = vi.spyOn(process.stdout, 'write');
    expect(await new PatchCommand(root, { ...options, json: false, dryRun: true }).execute()).toBe(0);
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining('Would save 1 change to ' + chosen));
    await expect(readFile(join(game, chosen))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await project()).toBe(JSON.stringify(manifest));
    expect(await update()).toBe(0);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).data.path).toBe(chosen);
    expect(JSON.parse(await project()).patchedDependencies[name + '@1.0.0']).toBe(chosen);
    expect(JSON.parse(await locked()).packages[name].patch.path).toBe(chosen);
    await writeFile(join(work, 'Source/file.cpp'), 'second edit');
    expect(await update()).toBe(0);
    expect(await readFile(join(game, chosen), 'utf8')).toContain('second edit');
    expect(await readFile(join(game, base + '.patch'), 'utf8')).toBe('belongs to someone else');
  });
  it('preserves a file created after a new patch was staged and succeeds on retry', async () => {
    await writeFile(join(work, 'Source/file.cpp'), 'mine');
    const defaultPath = join(game, 'patches', '@team+test@1.0.0.patch');
    const manifest = await project();
    const lock = await locked();
    const link = fs.link;
    vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
      expect(to).toBe(defaultPath);
      await writeFile(defaultPath, 'new unrelated file');
      return link(from, to);
    });
    expect(await update()).toBe(1);
    expect(await project()).toBe(manifest);
    expect(await locked()).toBe(lock);
    expect(await update()).toBe(0);
    expect(JSON.parse(await locked()).packages[name].patch.path).toBe('patches/@team+test@1.0.0-2.patch');
    expect(await readFile(defaultPath, 'utf8')).toBe('new unrelated file');
  });
  it('explains how to update an incomplete lockfile or create a missing one', async () => {
    await writeFile(join(game, 'uapkg.lock'), JSON.stringify({ lockfileVersion: 1, packages: {} }));
    expect(await new PatchCommand(root, { ...options, action: 'status' }).execute()).toBe(1);
    expect(failureMessage()).toContain(
      `${name} is missing from uapkg.lock.\nRun "uapkg install" to update the lockfile.`,
    );
    await rm(join(game, 'uapkg.lock'));
    expect(await update()).toBe(1);
    expect(failureMessage()).toContain('uapkg.lock');
    expect(failureMessage()).toContain('Run "uapkg install" to create it.');
  });
  it('identifies the checkout and how to keep its edits when switching to patching', async () => {
    const manifest = JSON.parse(await project());
    const local = join(game, 'DevTools');
    await rename(work, local);
    await symlink(local, work, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(
      join(game, 'uapkg.json'),
      JSON.stringify({ ...manifest, overrides: { [name]: { local: 'DevTools' } } }),
    );
    expect(await update()).toBe(1);
    expect(failureMessage()).toContain(`${name} is linked to the plugin folder "DevTools".`);
    expect(failureMessage()).toContain('uapkg unlink ' + name);
    expect(failureMessage()).toContain(`edit "Plugins/uapkg/${name}", then run "uapkg patch update ${name}"`);
    expect(record).not.toHaveBeenCalled();
  });
  it('refreshes the digest of an equivalent patch without rewriting its contents', async () => {
    await writeFile(join(work, 'Source/file.cpp'), 'edited');
    expect(await update()).toBe(0);
    const path = JSON.parse(await project()).patchedDependencies[name + '@1.0.0'];
    const changed = (await readFile(join(game, path), 'utf8')).replace('# uapkg-file ', '# uapkg-file  ');
    await writeFile(join(game, path), changed);
    const shortManifest = JSON.stringify({ ...JSON.parse(await project()), projectNote: 'retained' });
    await writeFile(join(game, 'uapkg.json'), shortManifest);
    expect(await update()).toBe(0);
    expect(await project()).toBe(shortManifest);
    expect(JSON.parse(await locked()).packages[name].patch.digest).toBe(patchHash(changed));
    expect(await readFile(join(game, path), 'utf8')).toBe(changed);
    expect(record).toHaveBeenCalledTimes(2);
    const editedAgain = changed.replace('# uapkg-file  ', '# uapkg-file   ');
    await writeFile(join(game, path), editedAgain);
    await writeFile(join(work, 'Source/file.cpp'), 'different installed edit');
    expect(await update()).toBe(0);
    const saved = await readFile(join(game, path), 'utf8');
    const divergent = saved
      .replace(patchHash('different installed edit'), patchHash('project patch edit'))
      .replace('+different installed edit', '+project patch edit');
    await writeFile(join(game, path), divergent);
    await writeFile(join(work, 'Source/file.cpp'), 'latest installed edit');
    expect(await update()).toBe(1);
    expect(failureMessage()).toContain(`"Source/file.cpp" differs from the patch in "${path}"`);
    expect(failureMessage()).toContain('--force');
    expect(
      await new PatchCommand(root, { action: 'update', packageName: name, dryRun: true, json: true }).execute(),
    ).toBe(1);
    expect(failureMessage()).toContain(
      'With --force, the project patch would use your installed changes for:\n  Source/file.cpp',
    );
    expect(JSON.parse(output.mock.calls.at(-1)![0]).diagnostics[0].data).toMatchObject({
      requiresForce: true,
      replacedPatchFiles: ['Source/file.cpp'],
    });
    expect(await withForce(true, () => update(true))).toBe(0);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).data).toMatchObject({
      saved: false,
      replacedPatchFiles: ['Source/file.cpp'],
    });
    expect(await readFile(join(game, path), 'utf8')).toBe(divergent);
    expect(await withForce(true, () => update())).toBe(0);
    expect(await readFile(join(game, path), 'utf8')).toContain('latest installed edit');
  });
  it('previews, saves and removes a scoped patch while leaving unselected edits on disk', async () => {
    await writeFile(join(work, 'Source/file.cpp'), 'two\n');
    await writeFile(join(work, 'Source/unsaved.cpp'), 'my edit\n');
    const originalLock = await locked();
    expect(await update(true)).toBe(0);
    expect(JSON.parse(output.mock.calls.at(-1)![0])).toMatchObject({
      status: 'ok',
      command: 'patch',
      diagnostics: [],
      data: { packageName: name, action: 'update', saved: false },
    });
    expect(await locked()).toBe(originalLock);
    expect(record).not.toHaveBeenCalled();
    expect(await update()).toBe(0);
    const entry = JSON.parse(await locked()).packages[name];
    const path = JSON.parse(await project()).patchedDependencies['@team/test@1.0.0'];
    const text = await readFile(join(game, path), 'utf8');
    expect(entry.patch).toMatchObject({ path, digest: patchHash(text), registryId: 'a'.repeat(64) });
    expect(text).not.toContain('unsaved.cpp');
    const files = record.mock.calls[0]![3] as Record<string, string>;
    expect(files['Source/unsaved.cpp']).toBe(patchHash('upstream\n').slice(7));
    expect(files['Source/file.cpp']).toBe(patchHash('two\n').slice(7));
    await writeFile(join(work, 'Source/file.cpp'), 'one\n');
    expect(await update()).toBe(0);
    expect(JSON.parse(await project()).patchedDependencies).toBeUndefined();
    expect(JSON.parse(await locked()).lockfileVersion).toBe(1);
    await expect(readFile(join(game, path))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(work, 'Source/unsaved.cpp'), 'utf8')).toBe('my edit\n');
  });
  it('previews encoded bytes for each selected binary and the entire saved patch', async () => {
    const retained = 'Source/retained.uasset';
    const included = 'Source/é.umap';
    const deleted = 'Source/deleted.uasset';
    const skipped = 'Source/skipped.uasset';
    const args = { ...options, binary: true, include: [included, deleted] };
    await writeFile(join(work, 'Source/file.cpp'), 'edited text\n');
    await writeFile(join(work, retained), Buffer.alloc(1200, 3));
    await writeFile(join(pristine, deleted), Buffer.alloc(1000, 1));
    expect(
      await new PatchCommand(root, { ...options, binary: true, include: ['Source/file.cpp', retained] }).execute(),
    ).toBe(0);
    const file = join(game, JSON.parse(await project()).patchedDependencies[name + '@1.0.0']);
    const previous = await readFile(file);
    await writeFile(join(work, included), Buffer.alloc(1000, 2));
    await writeFile(join(work, skipped), Buffer.alloc(3000, 4));
    expect(await new PatchCommand(root, { ...args, dryRun: true }).execute()).toBe(0);
    const { estimatedPatchBytes, changes } = JSON.parse(output.mock.calls.at(-1)![0]).data;
    expect(await readFile(file)).toEqual(previous);
    expect(changes).toContainEqual(expect.objectContaining({ path: skipped, selected: false }));
    expect(changes.find((change: { path: string }) => change.path === skipped)).not.toHaveProperty('patchBytes');
    const stdout = vi.spyOn(process.stdout, 'write');
    expect(await new PatchCommand(root, { ...args, dryRun: true, json: false }).execute()).toBe(0);
    const human = stdout.mock.calls.map(([text]) => text).join('');
    expect(human).toMatch(/é\.umap \(binary, [\d.]+ kB in patch\)/);
    expect(human).toMatch(/Estimated size of the complete patch file: [\d.]+ kB\./);
    expect(await new PatchCommand(root, args).execute()).toBe(0);
    const saved = await readFile(file);
    expect(estimatedPatchBytes).toBe(saved.length);
    expect(saved.toString()).toContain(retained);
    expect(saved.toString()).not.toContain(skipped);
    const entries = saved.toString().split(/(?=^# uapkg-file )/m);
    for (const path of [included, deleted]) {
      const bytes = Buffer.byteLength(
        entries.find((entry) => entry.startsWith('# uapkg-file ') && entry.includes(path))!,
      );
      expect(changes).toContainEqual(expect.objectContaining({ path, selected: true, patchBytes: bytes }));
    }
    expect(await new PatchCommand(root, { ...args, dryRun: true }).execute()).toBe(0);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).data).toHaveProperty('estimatedPatchBytes', saved.length);
  });
  it('reports zero encoded bytes when reverting the only patched binary', async () => {
    const path = 'Source/added.uasset';
    const args = { ...options, include: [path], binary: true };
    await writeFile(join(work, path), Buffer.from([0, 1, 2]));
    expect(await new PatchCommand(root, args).execute()).toBe(0);
    await rm(join(work, path));
    expect(await new PatchCommand(root, { ...args, dryRun: true }).execute()).toBe(0);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).data).toMatchObject({
      outcome: 'remove',
      estimatedPatchBytes: 0,
      changes: [{ path, change: 'deleted', patchBytes: 0 }],
    });
  });
  it('restores all managed project files if receipt activation fails', async () => {
    await writeFile(join(work, 'Source/file.cpp'), 'saved');
    expect(await update()).toBe(0);
    const json = await project(),
      lock = await locked(),
      path = JSON.parse(json).patchedDependencies['@team/test@1.0.0'];
    const patch = await readFile(join(game, path));
    await writeFile(join(work, 'Source/file.cpp'), 'latest');
    record.mockRejectedValueOnce(new Error('fixture receipt failure'));
    expect(await update()).toBe(1);
    expect(JSON.parse(output.mock.calls.at(-1)![0])).toMatchObject({
      status: 'error',
      command: 'patch',
      diagnostics: [{ code: 'PLUGIN_PATCH_FAILED', message: expect.stringContaining('fixture receipt failure') }],
    });
    expect(await project()).toBe(json);
    expect(await locked()).toBe(lock);
    expect(await readFile(join(game, path))).toEqual(patch);
    expect(await readFile(join(work, 'Source/file.cpp'), 'utf8')).toBe('latest');
  });
});

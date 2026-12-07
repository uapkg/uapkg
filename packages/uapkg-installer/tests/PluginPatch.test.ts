import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  type PatchBase,
  parsePluginPatch,
  patchHash,
  readProjectPatch,
  serializePluginPatch,
} from '@uapkg/package-manifest';
import { applyPluginPatch, textPatch } from '../src/patch/ApplyPluginPatch.ts';
import { capturePluginPatch } from '../src/patch/CapturePluginPatch.ts';
import { packageFiles } from '../src/core/ManagedPluginTree.ts';

const base: PatchBase = {
  name: '@studio/tools',
  version: '1.0.0',
  registryId: '1'.repeat(64),
  integrity: patchHash('source'),
};
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-patches-'));
  roots.push(root);
  const pristine = join(root, 'pristine'),
    working = join(root, 'working');
  await mkdir(pristine);
  await mkdir(working);
  return { root, pristine, working };
}
async function put(root: string, path: string, contents: string | Buffer) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), contents);
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('plugin patch capture and replay', () => {
  it(
    'produces a deterministic Git-readable text patch for additions, empty files, edits, and deletions',
    { timeout: 30_000 },
    async () => {
      const { root, pristine, working } = await fixture();
      await put(pristine, 'Source/A b.cpp', 'first\r\nline\r\n');
      await put(pristine, 'Source/deleted.cpp', 'gone');
      await put(pristine, 'Source/empty-delete.cpp', '');
      await put(working, 'Source/A b.cpp', 'first\r\nupdated\r\n');
      await put(working, 'Config/new.ini', 'new');
      await put(working, 'Source/empty-add.cpp', '');
      const patch = await capturePluginPatch(pristine, working, base, undefined);
      expect(patch.files).toHaveLength(5);
      expect((await capturePluginPatch(pristine, working, base, undefined)).text).toBe(patch.text);
      const stats = execFileSync('git', ['apply', '--numstat', '-'], {
        cwd: root,
        input: patch.text,
        encoding: 'utf8',
      });
      expect(stats).toContain('Source/A b.cpp');
      expect(stats).toContain('Source/empty-add.cpp');
      const gitStage = join(root, 'git-stage');
      await cp(pristine, gitStage, { recursive: true });
      execFileSync('git', ['apply', '--whitespace=nowarn', '-'], { cwd: gitStage, input: patch.text });
      expect(await packageFiles(gitStage)).toEqual(await packageFiles(working));
      const stage = join(root, 'stage');
      await cp(pristine, stage, { recursive: true });
      await applyPluginPatch(stage, patch.text, base);
      expect(await packageFiles(stage)).toEqual(await packageFiles(working));
      expect((await capturePluginPatch(pristine, working, base, patch.text)).changes).toEqual([]);
      await expect(applyPluginPatch(stage, patch.text, base)).rejects.toThrow('run "uapkg patch update @studio/tools"');
    },
  );
  it('replays changes from a regular file to a directory and from a directory to a regular file', async () => {
    const { pristine, working } = await fixture();
    await put(pristine, 'Source/a', 'old file');
    await put(pristine, 'Source/b/nested/old', 'old child');
    await put(working, 'Source/a/now-a-directory', 'new child');
    await put(working, 'Source/b', 'new file');
    const captured = await capturePluginPatch(pristine, working, base, undefined);
    await applyPluginPatch(pristine, captured.text, base);
    expect(await packageFiles(pristine)).toEqual(await packageFiles(working));
  });
  it('regenerates selected paths, removes selected reversions, and preserves saved and uncaptured file changes', async () => {
    const { pristine, working } = await fixture();
    await put(pristine, 'Source/a', '1');
    await put(pristine, 'Source/b', '2');
    await put(working, 'Source/a', 'edited');
    await put(working, 'Source/b', 'saved');
    const first = await capturePluginPatch(pristine, working, base, undefined);
    await put(working, 'Source/a', '1');
    await put(working, 'Source/b', 'additional unsaved edits');
    await put(working, 'Docs/note.txt', 'document');
    const preview = await capturePluginPatch(pristine, working, base, first.text);
    expect(preview.changes).toContainEqual(
      expect.objectContaining({ path: 'Docs/note.txt', selected: false, reason: expect.stringContaining('--include') }),
    );
    await expect(capturePluginPatch(pristine, working, base, first.text, { include: ['Docs'] })).rejects.toThrow(
      'Run "uapkg patch status @studio/tools" to see changed files. Use --include with a file path relative to the plugin folder',
    );
    const next = await capturePluginPatch(pristine, working, base, first.text, {
      include: ['Source/a', 'Docs/note.txt'],
    });
    expect(next.files.map((f) => f.path)).toEqual(['Docs/note.txt', 'Source/b']);
    expect(next.files[1]).toEqual(first.files.find((f) => f.path === 'Source/b'));
    expect(await readFile(join(working, 'Source/b'), 'utf8')).toBe('additional unsaved edits');
  });
  it('selects authored binary changes separately from incidental new build outputs', async () => {
    const { root, pristine, working } = await fixture();
    await put(pristine, 'Binaries/tool.dll', Buffer.from([0, 1]));
    await put(working, 'Binaries/tool.dll', Buffer.from([0, 2]));
    await put(pristine, 'Content/old.uasset', 'asset');
    await put(working, 'Content/new.umap', 'new data');
    await put(working, 'Intermediate/generated.cpp', 'unused');
    await put(working, 'Intermediate/unknown-format', Buffer.from([0, 21, 4]));
    await put(working, 'Intermediate/unicode.txt', 'a'.repeat(8191) + '💾');
    await put(working, 'Binaries/cache.dll', Buffer.from([0, 3]));
    await put(working, 'Saved/file', 'unused');
    await put(working, 'DerivedDataCache/cache', 'cache');
    await put(working, '.idea/settings', 'ignored');
    const defaultSelection = await capturePluginPatch(pristine, working, base, undefined);
    expect(defaultSelection.files).toEqual([]);
    expect(defaultSelection.changes).toContainEqual(
      expect.objectContaining({ path: 'Intermediate/unknown-format', binary: true, selected: false, generated: true }),
    );
    expect(defaultSelection.changes).toContainEqual(
      expect.objectContaining({ path: 'Intermediate/unicode.txt', binary: false, selected: false }),
    );
    expect(defaultSelection.changes).toContainEqual(
      expect.objectContaining({
        path: 'Content/new.umap',
        binary: true,
        selected: false,
        reason: expect.stringContaining('--include-binary-changes'),
      }),
    );
    const selected = await capturePluginPatch(pristine, working, base, undefined, { binary: true });
    expect(selected.files.map((f) => f.path)).toEqual(['Binaries/tool.dll', 'Content/new.umap', 'Content/old.uasset']);
    expect(selected.changes.find((change) => change.path === 'Binaries/tool.dll')?.generated).toBeUndefined();
    const stage = join(root, 'stage');
    await cp(pristine, stage, { recursive: true });
    await applyPluginPatch(stage, selected.text, base);
    expect(await readFile(join(stage, 'Binaries/tool.dll'))).toEqual(Buffer.from([0, 2]));
    expect(await readFile(join(stage, 'Content/new.umap'), 'utf8')).toBe('new data');
    await expect(readFile(join(stage, 'Content/old.uasset'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(applyPluginPatch(stage, selected.text, { ...base, registryId: '2'.repeat(64) })).rejects.toThrow(
      'Use a patch made for this version of @studio/tools.',
    );
    await expect(applyPluginPatch(stage, selected.text.replace('AAI=', 'AAM='), base)).rejects.toThrow(
      'Binary patch payload',
    );
    expect(
      (
        await capturePluginPatch(pristine, working, base, undefined, { include: ['Intermediate/generated.cpp'] })
      ).files.map((f) => f.path),
    ).toEqual(['Intermediate/generated.cpp']);
  });
  it('does not traverse a linked working directory or a link replacing managed files', async () => {
    const { root, pristine, working } = await fixture();
    await put(pristine, 'Source/test.cpp', 'original');
    const external = join(root, 'external');
    await put(external, 'test.cpp', 'external');
    await symlink(external, join(working, 'Source'), process.platform === 'win32' ? 'junction' : 'dir');
    expect((await capturePluginPatch(pristine, working, base, undefined)).files).toEqual([]);
    await expect(
      capturePluginPatch(pristine, working, base, undefined, { include: ['Source/test.cpp'] }),
    ).rejects.toThrow('linked directory');
    const linked = join(root, 'linked');
    await symlink(working, linked, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(capturePluginPatch(pristine, linked, base, undefined)).rejects.toThrow('linked plugin');
    await expect(readProjectPatch(working, 'Source/edits.patch')).rejects.toThrow('linked');
  });
  it('rejects malformed bodies, duplicate file entries and protected plugin metadata', async () => {
    const { pristine, working } = await fixture();
    await put(working, 'Source/a.cpp', 'one');
    const first = await capturePluginPatch(pristine, working, base, undefined);
    await expect(applyPluginPatch(pristine, first.text + 'unexpected\n', base)).rejects.toThrow();
    expect(() => parsePluginPatch(serializePluginPatch(base, [first.files[0]!, first.files[0]!]))).toThrow(
      'Duplicate patch file',
    );
    const protectedPatch = serializePluginPatch(base, [{ ...first.files[0]!, path: 'uapkg.json' }]);
    await expect(applyPluginPatch(pristine, protectedPatch, base)).rejects.toThrow(
      "For dependency changes, edit the project's uapkg.json",
    );
    await put(pristine, 'Source/a.cpp', 'different');
    await expect(applyPluginPatch(pristine, first.text, base)).rejects.toThrow(
      'The patch adds "Source/a.cpp", but the plugin version in uapkg.lock already contains this file',
    );
  });
  it('identifies missing, malformed and unsafe project patch files', async () => {
    const { root } = await fixture();
    const path = 'patches/mesh.patch';
    await expect(readProjectPatch(root, path)).rejects.toThrow(
      'remove its entry from patchedDependencies in uapkg.json',
    );
    await put(root, path, 'invalid\n');
    await expect(readProjectPatch(root, path)).rejects.toThrow(
      'Cannot read patch file "patches/mesh.patch". Invalid uapkg patch header.',
    );
    await put(root, path, Buffer.from([0xff]));
    await expect(readProjectPatch(root, path)).rejects.toThrow('The file must use UTF-8.');
    await expect(readProjectPatch(root, '../mesh.patch')).rejects.toThrow('Invalid patch path "../mesh.patch"');
  });
  it('accepts in-place descriptor metadata and platform fixes and rejects dependency or executable changes on replay', async () => {
    const { root, pristine, working } = await fixture();
    const path = 'Tools.uplugin';
    const descriptor = {
      FileVersion: 3,
      VersionName: '1.0.0',
      Description: 'old',
      Plugins: [{ Name: 'Core', Enabled: true }],
      Modules: [{ Name: 'Tools', Type: 'Runtime' }],
    };
    const serialize = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
    const original = serialize(descriptor);
    const fixed = serialize({
      ...descriptor,
      Description: 'updated',
      SupportedTargetPlatforms: ['Win64', 'Linux'],
      Modules: [{ ...descriptor.Modules[0], PlatformAllowList: ['Win64', 'Linux'] }],
    });
    await put(pristine, path, original);
    await put(working, path, fixed);
    const patch = await capturePluginPatch(pristine, working, base, undefined);
    expect(patch.files.map((file) => file.path)).toEqual([path]);
    const stage = join(root, 'stage');
    await cp(pristine, stage, { recursive: true });
    await applyPluginPatch(stage, patch.text, base);
    expect(await readFile(join(stage, path))).toEqual(fixed);
    for (const altered of [
      { ...descriptor, Plugins: [] },
      { ...descriptor, VersionName: '2.0.0' },
      { ...descriptor, PostBuildSteps: { Win64: ['echo hello'] } },
      { ...descriptor, Modules: [{ ...descriptor.Modules[0], Type: 'Editor' }] },
      { ...descriptor, SupportedTargetPlatforms: 'invalid' },
      'malformed',
    ]) {
      const unsafe = serialize(altered);
      await put(working, path, unsafe);
      const preview = await capturePluginPatch(pristine, working, base, undefined, { include: [path] });
      expect(preview.changes).toContainEqual(
        expect.objectContaining({ path, selected: false, reason: expect.stringContaining('descriptor') }),
      );
      const edited = serializePluginPatch(base, [
        {
          path,
          before: patchHash(original),
          after: patchHash(unsafe),
          binary: false,
          body: textPatch(path, original, unsafe),
        },
      ]);
      await expect(applyPluginPatch(pristine, edited, base)).rejects.toThrow(/descriptor/);
    }
    await rm(join(working, path));
    await put(working, 'Renamed.uplugin', original);
    expect((await capturePluginPatch(pristine, working, base, undefined)).files).toEqual([]);
    expect(await readFile(join(pristine, path))).toEqual(original);
  });
});

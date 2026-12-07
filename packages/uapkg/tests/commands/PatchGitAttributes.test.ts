import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ManifestInstallWriter } from '@uapkg/package-manifest';
import { planPatchAttributes } from '../../src/commands/PatchGitAttributes.ts';

let repo: string;
function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trimEnd();
}
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'uapkg-patch-attributes-test-'));
  git('init', '--quiet', '--template=');
  git('config', 'core.autocrlf', 'true');
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('Git attributes for saved project patches', () => {
  it('explains how to make Git available when the project uses Git', async () => {
    vi.stubEnv('PATH', repo);
    try {
      await expect(planPatchAttributes(repo, 'patches/mesh.patch')).rejects.toThrow(
        'Install Git or add it to PATH, then retry the patch update.',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('keeps the exact patch bytes on checkout and leaves neighboring files under their original attributes', async () => {
    const project = join(repo, 'project');
    await mkdir(join(project, 'custom'), { recursive: true });
    const attributes = join(project, 'custom', '.gitattributes');
    await writeFile(attributes, '*.patch text eol=crlf\r\n# retain this comment');
    const file = 'custom/a [01].patch';
    const planned = (await planPatchAttributes(project, file))!;
    expect(planned.edit.name).toBe('custom/.gitattributes');
    expect(planned.edit.contents).toMatch(/^\*\.patch text eol=crlf\r\n# retain this comment\r\n/);
    const contents = 'LF\nCRLF\r\n';
    const result = await new ManifestInstallWriter().writeCapture(
      project,
      [planned.edit, { name: file, expected: null, contents }],
      planned.verify,
    );
    expect(result.ok).toBe(true);
    expect(await planPatchAttributes(project, file)).toBeUndefined();
    const neighbor = 'project/custom/a 1.patch';
    expect(git('check-attr', 'text', '--', neighbor)).toContain('text: set');
    git('add', '--', 'project/custom');
    await rm(join(project, file));
    git('checkout-index', '--', 'project/' + file);
    expect(await readFile(join(project, file), 'utf8')).toBe(contents);
  });

  it('honors an existing shared rule from above the project and adds no duplicate', async () => {
    await mkdir(join(repo, 'project'));
    await writeFile(join(repo, '.gitattributes'), 'project/patches/*.patch -text\n');
    expect(await planPatchAttributes(join(repo, 'project'), 'patches/mesh.patch')).toBeUndefined();
  });

  it('adds a portable rule when conversion is disabled only on this machine', async () => {
    await mkdir(join(repo, '.git/info'), { recursive: true });
    await writeFile(join(repo, '.git/info/attributes'), '*.patch -text\n');
    const planned = (await planPatchAttributes(repo, 'patches/mesh.patch'))!;
    expect(planned.edit).toEqual({ name: '.gitattributes', expected: null, contents: '/patches/mesh.patch -text\n' });
    await writeFile(join(repo, planned.edit.name), planned.edit.contents);
    await planned.verify();
    expect(await planPatchAttributes(repo, 'patches/mesh.patch')).toBeUndefined();
  });

  it('rolls back the patch and attributes when a higher-priority local rule still forces conversion', async () => {
    await mkdir(join(repo, '.git/info'), { recursive: true });
    await writeFile(join(repo, '.git/info/attributes'), '*.patch text\n');
    const name = 'patches/mesh.patch';
    const planned = (await planPatchAttributes(repo, name))!;
    const written = await new ManifestInstallWriter().writeCapture(
      repo,
      [planned.edit, { name, contents: 'example\n', expected: null }],
      planned.verify,
    );
    expect(written.ok).toBe(false);
    expect(written.diagnostics[0]?.message).toContain('.git/info/attributes');
    for (const path of [name, planned.edit.name])
      await expect(readFile(join(repo, path))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

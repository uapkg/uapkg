import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { projectStateDirectory } from '../src/core/ProjectStateDirectory.ts';

let temp: string, workspace: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'uapkg-state-ignore-'));
  workspace = join(temp, 'project');
  await mkdir(workspace);
});
afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

it('writes a self-ignoring rule on use and keeps project files visible to Git', async () => {
  const emptyConfig = join(temp, 'gitconfig');
  await writeFile(emptyConfig, '');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.excludesFile=' + emptyConfig, ...args], {
      cwd: workspace,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' },
    });
  git('init', '--template=', '-q');
  const visible = ['uapkg.json', 'uapkg.lock', 'patches/mesh.patch', '.uapkg/config.json', '.uapkg/integration.ts'];
  const hidden = ['.uapkg/state/.gitignore', '.uapkg/state/links/mesh/link.json', '.uapkg/state/installed/mesh.json'];
  const state = await projectStateDirectory(workspace, 'read');
  await projectStateDirectory(workspace, 'backfill');
  expect(await readdir(workspace)).toEqual(['.git']);
  await Promise.all(Array.from({ length: 8 }, () => projectStateDirectory(workspace, 'write')));
  await Promise.all(
    ['patches', '.uapkg/state/links/mesh', '.uapkg/state/installed'].map((dir) =>
      mkdir(join(workspace, dir), { recursive: true }),
    ),
  );
  for (const file of [...visible, ...hidden.slice(1)]) await writeFile(join(workspace, file), '{}');
  expect(
    git('check-ignore', '--no-index', '--', ...hidden, ...visible)
      .trim()
      .split(/\r?\n/),
  ).toEqual(hidden);
  expect(git('ls-files', '--others', '--exclude-standard').trim().split(/\r?\n/).sort()).toEqual(visible.sort());
  expect(await readFile(join(state, '.gitignore'), 'utf8')).toMatch(/^(\*\n)+$/);
  const custom = '# Preserve these project rules\r\n!installed/';
  await writeFile(join(state, '.gitignore'), custom);
  await projectStateDirectory(workspace, 'backfill');
  await projectStateDirectory(workspace, 'backfill');
  expect(await readFile(join(state, '.gitignore'), 'utf8')).toBe(custom + '\n*\n');
});

it('refuses linked state directories or ignore files without changing their targets', async () => {
  const outside = join(temp, 'outside');
  await mkdir(outside);
  const root = join(workspace, '.uapkg');
  await symlink(outside, root, 'junction');
  await expect(projectStateDirectory(workspace, 'write')).rejects.toThrow('Rename it so uapkg can create its folder');
  await rm(root);
  await mkdir(root);
  const state = join(root, 'state');
  await symlink(outside, state, 'junction');
  await expect(projectStateDirectory(workspace, 'backfill')).rejects.toThrow(
    'Rename it so uapkg can create its folder',
  );
  await rm(state);
  await mkdir(state);
  const ignore = join(state, '.gitignore');
  await symlink(outside, ignore, 'junction');
  await expect(projectStateDirectory(workspace, 'write')).rejects.toThrow('regular Git ignore file');
  expect(await readdir(outside)).toEqual([]);
  await rm(ignore);
  const original = join(temp, 'original');
  await writeFile(original, 'custom');
  await link(original, ignore);
  await expect(projectStateDirectory(workspace, 'write')).rejects.toThrow('shared Git ignore file');
  expect(await readFile(original, 'utf8')).toBe('custom');
});

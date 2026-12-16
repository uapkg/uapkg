import { symlink } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { directoryLinker } from '../src/core/DirectoryLink.ts';

vi.mock(import('node:fs/promises'), async (load) => ({ ...(await load()), symlink: vi.fn() }));

const source = resolve('Shared/Plugin');
const stage = resolve('Game/.uapkg/state/staging/link');
const parent = resolve('Game/Plugins/Feature');

beforeEach(() => {
  vi.mocked(symlink).mockReset();
});

it.each([false, true])(
  'creates relative links calculated from the published location (Windows %s)',
  async (windows) => {
    await directoryLinker(windows)(source, stage, parent);
    expect(symlink).toHaveBeenCalledExactlyOnceWith(relative(parent, source), stage, 'dir');
  },
);

it('uses absolute Windows junctions after the first denied directory symlink', async () => {
  const create = directoryLinker(true);
  vi.mocked(symlink).mockRejectedValueOnce(Object.assign(new Error(), { code: 'EPERM' }));
  await create(source, stage, parent);
  await create(source, join(parent, 'Other'), parent);
  expect(vi.mocked(symlink).mock.calls).toEqual([
    [relative(parent, source), stage, 'dir'],
    [source, stage, 'junction'],
    [source, join(parent, 'Other'), 'junction'],
  ]);
});

it.each([
  [true, 'EEXIST'],
  [true, 'ENOENT'],
  [false, 'EPERM'],
] as const)('does not hide filesystem errors (Windows %s, %s)', async (windows, code) => {
  const error = Object.assign(new Error(), { code });
  vi.mocked(symlink).mockRejectedValueOnce(error);
  await expect(directoryLinker(windows)(source, stage, parent)).rejects.toBe(error);
  expect(symlink).toHaveBeenCalledTimes(1);
});

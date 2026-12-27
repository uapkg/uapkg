import fs, { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

vi.mock(import('node:fs/promises'), async (load) => {
  const io = await load();
  return { ...io, rename: vi.fn(io.rename) };
});

let root: string, game: string, transactions: string;
const project = { kind: 'project', name: 'game', version: '1.0.0' };

async function put(path: string, data: unknown) {
  const file = join(game, path);
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'uapkg-diagnostics-')));
  game = join(root, 'Game');
  transactions = join(game, '.uapkg/state/transactions');
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  vi.stubEnv('UAPKG_OFFLINE', '1');
  await put('Game.uproject', { FileVersion: 3, Modules: [{ Name: 'Game', Type: 'Runtime' }] });
  await put('.uapkg/config.json', { install: { shardIndexing: false } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

function denied(code: string) {
  // Deliberately omit paths from the message. The operation must supply its own target.
  return Object.assign(new Error('blocked by test'), { code });
}

it.each(['json', 'text'])(
  'identifies lock publication and manifest restoration separately on failure and retry (%s)',
  async (format) => {
    await put('uapkg.json', { ...project, dependencies: { mesh: 'local:../Mesh' } });
    await put('../Mesh/uapkg.json', { kind: 'plugin', name: 'mesh', version: '1.0.0' });
    await put('../Mesh/Mesh.uplugin', { FileVersion: 3 });
    await fixtureCli(game, ['install']);
    const lock = join(game, 'uapkg.lock');
    const manifest = join(game, 'uapkg.json');
    const original = await fs.readFile(manifest);
    const move = fs.rename;
    const fail = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === lock && String(from).endsWith('.pending')) throw denied('EPERM');
      if (to === manifest && String(from).endsWith('.previous')) throw denied('EBUSY');
      return move(from, to);
    });
    const failed = await fixtureCli(game, ['remove', 'mesh', ...(format === 'json' ? ['--json'] : [])], 1);
    const recovery = {
      code: 'MANIFEST_RECOVERY_FAILED',
      data: {
        phase: 'rollback',
        filePath: manifest,
        fsCode: 'EBUSY',
        sourcePath: expect.stringMatching(/\.previous$/),
      },
    };
    if (format === 'text') {
      const output = failed.replace(/\s/g, '');
      for (const text of [
        `Could not write the project file "${lock}". EPERM`,
        `Could not restore the project file "${manifest}". EBUSY`,
      ])
        expect(output).toContain(text.replace(/\s/g, ''));
    } else
      expect(JSON.parse(failed).diagnostics).toMatchObject([
        { code: 'MANIFEST_WRITE_ERROR', data: { phase: 'publish', filePath: lock, fsCode: 'EPERM' } },
        recovery,
        { code: 'WORKSPACE_RECOVERY_FAILED', hint: expect.stringContaining('uapkg install') },
      ]);
    const retry = JSON.parse(await fixtureCli(game, ['install', '--frozen', '--json'], 1));
    expect(retry.diagnostics).toMatchObject([recovery, { code: 'WORKSPACE_RECOVERY_FAILED' }]);
    fail.mockRestore();
    await fixtureCli(game, ['install', '--frozen']);
    expect(await fs.readFile(manifest)).toEqual(original);
    expect(await fs.readdir(transactions)).toEqual([]);
  },
);

it.each(['both', 'runtime', 'text'])(
  'retains the commit failure and each distinct rollback error once (%s)',
  async (mode) => {
    const pin = (version: string) =>
      put('Meter/uapkg.json', { kind: 'shard', shardType: 'runtime', name: 'meter', version });
    await put('uapkg.json', { ...project, dependencies: { meter: 'local:Meter' } });
    await pin('1.0.0');
    await put('Meter/include/shard.h', 'namespace UAPKG_RUNTIME {}\n');
    await put('Meter/src/Unit.cpp', '// runtime\n');
    await fixtureCli(game, ['install']);
    const runtime = join(game, 'Source/UapkgShardRuntime');
    const lock = join(game, 'uapkg.lock');
    const previous = await fs.readFile(lock);
    await pin('1.1.0');
    const write = fs.writeFile,
      move = fs.rename;
    const commit = vi.spyOn(fs, 'writeFile').mockImplementation(async (path, data, options) => {
      if (typeof path === 'string' && basename(path) === 'committed' && basename(dirname(path)).startsWith('shards-'))
        throw denied('ENOSPC');
      return write(path, data, options);
    });
    const restore = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (mode !== 'runtime' && to === lock && String(from).endsWith('.previous')) throw denied('EBUSY');
      return move(from, to);
    });
    let attempts = 0;
    await vi.mocked(rename).withImplementation(
      async (from, to) => {
        if (to === runtime && basename(String(from)) === 'old') {
          attempts++;
          throw denied('EBUSY');
        }
        await move(from, to);
      },
      async () => {
        if (mode === 'text') {
          const text = await fixtureCli(game, ['install'], 1);
          // The terminal renderer wraps long paths to fit the available columns.
          for (const part of ['committed', lock, runtime, 'uapkg install', 'ENOSPC', 'EBUSY'])
            expect(text.replace(/\s/g, '')).toContain(part.replace(/\s/g, ''));
          expect(text).not.toContain('previous managed installation is intact');
          return;
        }
        const result = JSON.parse(await fixtureCli(game, ['install', '--json'], 1));
        expect(result.diagnostics).toMatchObject([
          {
            code: 'INSTALL_COMMIT_FAILED',
            data: { phase: 'commit', filePath: expect.stringMatching(/committed$/), fsCode: 'ENOSPC' },
          },
          ...(mode === 'both' ? [{ code: 'MANIFEST_RECOVERY_FAILED', data: { filePath: lock, fsCode: 'EBUSY' } }] : []),
          {
            code: 'SHARD_RECOVERY_FAILED',
            data: {
              participant: 'shards',
              phase: 'rollback',
              filePath: runtime,
              fsCode: 'EBUSY',
              reason: 'blocked by test',
            },
          },
          { code: 'WORKSPACE_RECOVERY_FAILED', data: { journalPath: expect.stringContaining('install-') } },
        ]);
        expect(result.diagnostics[0].data.filePath).toBe(join(result.diagnostics[0].data.journalPath, 'committed'));
      },
    );
    expect(attempts).toBe(mode === 'runtime' ? 2 : 1);
    commit.mockRestore();
    restore.mockRestore();
    await pin('1.0.0');
    const recovered = JSON.parse(await fixtureCli(game, ['install', '--frozen', '--json']));
    expect(recovered.diagnostics).toEqual([]);
    expect(await fs.readdir(transactions)).toEqual([]);
    expect(await fs.readFile(lock)).toEqual(previous);
  },
);

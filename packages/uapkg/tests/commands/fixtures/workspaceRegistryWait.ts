import { readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { getRegistryLockPath, getRegistryMetadataPath, RegistryLock } from '@uapkg/registry-core';
import { expect, vi } from 'vite-plus/test';
import { CompositionRoot } from '../../../src/app/CompositionRoot.ts';
import { UAPKGApplication } from '../../../src/app/UAPKGApplication.ts';
import { UAPKGCommandLineParser } from '../../../src/cli/parsing/UAPKGCommandLineParser.ts';
import { FileRegistryGrantLock } from '../../../src/control-plane/RegistryGrantLock.ts';
import { JsonReporter } from '../../../src/reporting/JsonReporter.ts';

export async function verifyWorkspaceRegistryWait(game: string) {
  const registry = new CompositionRoot({ cwd: game }).registryCore.getOrCreateRegistry('default');
  if (!registry.ok) throw new Error(JSON.stringify(registry.diagnostics));
  const { shortId } = registry.value;
  const metadata = getRegistryMetadataPath(shortId);
  const registryPath = getRegistryLockPath(shortId);
  const writer = new RegistryLock(registryPath);
  const locks = join(game, '.uapkg/state/locks');
  const workspacePath = new FileRegistryGrantLock(locks).pathFor('workspace', 'install');
  const lockfile = join(game, 'uapkg.lock');
  const args = ['install', '--json'];
  const parsed = await new UAPKGCommandLineParser().parse(['node', 'uapkg', ...args]);
  const install = () => new UAPKGApplication().run({ ...parsed, cwd: game }, args);
  let first: Promise<number> | undefined;
  let second: Promise<number> | undefined;

  // Simulate a registry writer between cloning and publishing its metadata.
  expect((await writer.acquire()).ok).toBe(true);
  try {
    await rename(metadata, metadata + '.pending');
    const registryWait = vi.spyOn(RegistryLock.prototype, 'acquire');
    const reports = vi.spyOn(JsonReporter.prototype, 'emit').mockImplementation(() => {});
    // Keep real timers for I/O and Vitest's own timeout. Control just the deadline clocks.
    const wait = { interval: 5, timeout: 5000 };
    let elapsed = 0;
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start + elapsed);
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    first = install();
    await vi.waitFor(
      () => expect(registryWait).toHaveBeenCalledWith(60_000, expect.objectContaining({ registryName: 'default' })),
      wait,
    );
    const owner = await readFile(workspacePath, 'utf8');
    const manifest = await readFile(join(game, 'uapkg.json'));
    const poll = vi.spyOn(globalThis, 'setTimeout');
    second = install();
    // Both commands use real locks and filesystem operations. Advance their clocks
    // only after the waiting writer has scheduled the next workspace poll.
    const waitForPoll = (ms: number) =>
      vi.waitFor(() => expect(poll).toHaveBeenCalledWith(expect.any(Function), ms), wait);
    await waitForPoll(50);
    elapsed = 29_999;
    await waitForPoll(1);
    expect(reports).not.toHaveBeenCalled();
    elapsed = 30_000;
    await vi.waitFor(() => expect(reports).toHaveBeenCalledOnce(), wait);
    expect(await second).toBe(1);
    expect(reports).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: 'error',
        command: 'install',
        diagnostics: [
          expect.objectContaining({
            code: 'WORKSPACE_COMMAND_FAILED',
            message: 'Timed out waiting for another uapkg command to finish in this workspace.',
          }),
        ],
      }),
    );
    expect(registryWait).toHaveBeenCalledOnce();
    expect(await readFile(workspacePath, 'utf8')).toBe(owner);
    expect(JSON.parse(await readFile(registryPath, 'utf8')).pid).toBe(process.pid);
    expect(await readFile(join(game, 'uapkg.json'))).toEqual(manifest);
    await expect(readFile(lockfile)).rejects.toMatchObject({ code: 'ENOENT' });
    await rename(metadata + '.pending', metadata);
    expect((await writer.release()).ok).toBe(true);
    expect(await first).toBe(0);
    const installed = await readFile(lockfile);
    expect(JSON.parse(installed.toString()).packages.mesh.version).toBe('1.4.2');
    expect(await readFile(join(game, 'Plugins/uapkg/mesh/asset.txt'), 'utf8')).toBe('pristine registry asset\n');
    expect(await install()).toBe(0);
    expect(await readFile(lockfile)).toEqual(installed);
    expect(await readdir(locks)).toEqual([]);
    await expect(readFile(registryPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await writer.release();
    await Promise.allSettled([first, second]);
    vi.restoreAllMocks();
  }
}

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installedReceiptPath } from '@uapkg/common';
import { VersionRangeSchema } from '@uapkg/common-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { PackageManifest } from '../src/core/PackageManifest.ts';
import { ManifestInstallWriter, recoverManifestTransactions } from '../src/io/ManifestInstallWriter.ts';

const writer = new ManifestInstallWriter();
const denied = () => Object.assign(new Error('simulated interruption'), { code: 'EACCES' });

describe('recoverable manifest writes', () => {
  let sandbox: string;
  let workspace: string;
  let transactions: string;
  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'uapkg-manifest-transactions-')));
    workspace = join(sandbox, 'project');
    await fs.mkdir(workspace);
    transactions = join(workspace, '.uapkg', 'state', 'transactions');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  function interruptBeforeCleanup() {
    const rename = fs.rename;
    return vi.spyOn(fs, 'rename').mockImplementation((from, to) => {
      if (String(to).endsWith('.finished')) throw denied();
      return rename(from, to);
    });
  }

  it.each(['0.previous', '0.pending', 'journal.json', '0.applied'])(
    'reports the exact transaction file when writing %s fails',
    async (name) => {
      const file = join(workspace, 'uapkg.json');
      await fs.writeFile(file, 'original');
      const write = fs.writeFile;
      let blocked: string | undefined;
      vi.spyOn(fs, 'writeFile').mockImplementation(async (path, data, options) => {
        if (typeof path === 'string' && basename(path) === name) {
          blocked = path;
          throw denied();
        }
        return write(path, data, options);
      });
      const result = await writer.write(workspace, [{ name: 'uapkg.json', expected: 'original', contents: 'updated' }]);
      expect(blocked).toBeDefined();
      expect(result.diagnostics).toMatchObject([
        {
          code: 'MANIFEST_WRITE_ERROR',
          data: {
            participant: 'manifest',
            phase: 'publish',
            filePath: blocked,
            journalPath: dirname(blocked!),
            fsCode: 'EACCES',
          },
        },
      ]);
      expect(await fs.readFile(file, 'utf8')).toBe('original');
      expect(await fs.readdir(transactions)).toEqual([]);
    },
  );

  it('recovers a terminated process before a direct dependency mutation reads the project', async () => {
    const file = join(workspace, 'uapkg.json');
    const original = JSON.stringify({ kind: 'project', name: 'game', version: '0.0.1' });
    await fs.writeFile(file, original);
    const child = fileURLToPath(new URL('./fixtures/interruptManifestCapture.mjs', import.meta.url));
    await expect(
      promisify(execFile)(process.execPath, [
        '--conditions=uapkg-source',
        '--experimental-strip-types',
        child,
        workspace,
        original,
      ]),
    ).rejects.toMatchObject({ code: 73 });
    expect(await fs.readFile(file, 'utf8')).toBe('incomplete project');
    const pm = new PackageManifest({ manifestRoot: workspace, registryCore: {} as RegistryCore });
    const result = await pm.addDependency('mesh', { version: VersionRangeSchema.parse('1.2.3') });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
      name: 'game',
      dependencies: { mesh: '1.2.3' },
    });
    expect(await fs.readdir(transactions)).toEqual([]);
  });

  it('restores a replacement, a deletion and a new file on restart, leaving previews read-only', async () => {
    const manifest = join(workspace, 'uapkg.json');
    const obsolete = join(workspace, 'obsolete.patch');
    const created = join(workspace, 'new.patch');
    await fs.writeFile(manifest, 'original');
    await fs.writeFile(obsolete, 'removed');
    const interruption = interruptBeforeCleanup();
    const result = await writer.writeCapture(
      workspace,
      [
        { name: 'uapkg.json', expected: 'original', contents: 'changed' },
        { name: 'obsolete.patch', expected: 'removed', contents: null },
        { name: 'new.patch', expected: null, contents: 'new' },
      ],
      async () => {},
    );
    interruption.mockRestore();
    expect(result.ok).toBe(false);
    const [name] = await fs.readdir(transactions);
    const directory = join(transactions, name!);
    expect(result.diagnostics).toMatchObject([
      {
        code: 'INSTALL_CLEANUP_FAILED',
        data: {
          participant: 'manifest',
          phase: 'cleanup',
          sourcePath: directory,
          filePath: directory + '.finished',
          journalPath: directory,
          fsCode: 'EACCES',
        },
      },
    ]);
    expect(await fs.readFile(join(directory, '0.previous'), 'utf8')).toBe('original');
    expect(await fs.readFile(join(directory, 'journal.json'), 'utf8')).toContain('obsolete.patch');
    await expect(recoverManifestTransactions(workspace, true)).rejects.toThrow('without --dry-run');
    expect(await fs.readFile(manifest, 'utf8')).toBe('changed');
    expect(await fs.readFile(created, 'utf8')).toBe('new');
    await expect(fs.stat(obsolete)).rejects.toMatchObject({ code: 'ENOENT' });
    await recoverManifestTransactions(workspace);
    await recoverManifestTransactions(workspace);
    expect(await fs.readFile(manifest, 'utf8')).toBe('original');
    expect(await fs.readFile(obsolete, 'utf8')).toBe('removed');
    await expect(fs.stat(created)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(transactions)).toEqual([]);
  });

  it('restores a workspace manifest and its root lock together without following a replaced member', async () => {
    const dir = join(workspace, 'Plugins', 'Inventory');
    const lock = join(workspace, 'uapkg.lock');
    const manifest = join(dir, 'uapkg.json');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(manifest, 'old member');
    await fs.writeFile(lock, 'old lock');
    const interruption = interruptBeforeCleanup();
    const result = await writer.write(workspace, [
      { name: 'Plugins/Inventory/uapkg.json', expected: 'old member', contents: 'new member' },
      { name: 'uapkg.lock', expected: 'old lock', contents: 'new lock' },
    ]);
    interruption.mockRestore();
    expect(result.ok).toBe(false);
    expect(await fs.readFile(manifest, 'utf8')).toBe('new member');
    expect(await fs.readFile(lock, 'utf8')).toBe('new lock');
    const external = join(sandbox, 'other');
    await fs.rename(dir, external);
    await fs.symlink(external, dir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(recoverManifestTransactions(workspace)).rejects.toThrow();
    expect(await fs.readFile(join(external, 'uapkg.json'), 'utf8')).toBe('new member');
    expect(await fs.readFile(lock, 'utf8')).toBe('new lock');
    await fs.unlink(dir);
    await fs.rename(external, dir);
    await recoverManifestTransactions(workspace);
    expect(await fs.readFile(manifest, 'utf8')).toBe('old member');
    expect(await fs.readFile(lock, 'utf8')).toBe('old lock');
    expect(await fs.readdir(transactions)).toEqual([]);
  });

  it('protects later edits and validates the complete journal before applying a rollback', async () => {
    const file = join(workspace, 'uapkg.json');
    await fs.writeFile(file, 'old');
    const interruption = interruptBeforeCleanup();
    expect((await writer.write(workspace, [{ name: 'uapkg.json', contents: 'new' }])).ok).toBe(false);
    interruption.mockRestore();
    await fs.writeFile(file, 'user edit');
    await expect(recoverManifestTransactions(workspace)).rejects.toThrow('Keep your edits');
    expect(await fs.readFile(file, 'utf8')).toBe('user edit');
    const [name] = await fs.readdir(transactions);
    const journal = join(transactions, name!, 'journal.json');
    const original = await fs.readFile(journal, 'utf8');
    const unsafe = JSON.parse(original);
    unsafe.entries.push({ ...unsafe.entries[0], name: '../outside.json' });
    await fs.writeFile(journal, JSON.stringify(unsafe));
    await fs.writeFile(file, 'new');
    await expect(recoverManifestTransactions(workspace)).rejects.toThrow('Invalid patch path');
    expect(await fs.readFile(file, 'utf8')).toBe('new');
    await fs.writeFile(journal, original);
    await recoverManifestTransactions(workspace);
    expect(await fs.readFile(file, 'utf8')).toBe('old');
  });

  it.each([true, false])(
    'uses a changed installed receipt as the capture commit point (changed=%s)',
    async (activate) => {
      const receipt = installedReceiptPath(workspace, 'mesh');
      await fs.mkdir(dirname(receipt), { recursive: true });
      await fs.writeFile(receipt, JSON.stringify({ packageName: 'mesh', activationId: 'old' }));
      const file = join(workspace, 'uapkg.json');
      await fs.writeFile(file, 'old');
      const interruption = interruptBeforeCleanup();
      const result = await writer.writeCapture(
        workspace,
        [{ name: 'uapkg.json', expected: 'old', contents: 'new' }],
        async () => {
          if (activate) await fs.writeFile(receipt, JSON.stringify({ packageName: 'mesh', activationId: 'activated' }));
        },
        'mesh',
      );
      expect(result.ok).toBe(false);
      interruption.mockRestore();
      await recoverManifestTransactions(workspace);
      expect(await fs.readFile(file, 'utf8')).toBe(activate ? 'new' : 'old');
      expect(await fs.readdir(transactions)).toEqual([]);
    },
  );

  it.each([true, false])(
    'publishes new cross-volume files when local hard links are available=%s',
    async (hardLinks) => {
      const link = fs.link;
      const target = join(workspace, 'new.patch');
      const attempts: string[] = [];
      vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
        attempts.push(String(from));
        if (String(from).startsWith(transactions)) throw Object.assign(new Error('across volumes'), { code: 'EXDEV' });
        expect(dirname(String(from))).toBe(workspace);
        expect(await fs.readFile(from, 'utf8')).toBe('complete');
        if (!hardLinks) throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' });
        return link(from, to);
      });
      const result = await writer.writeCapture(
        workspace,
        [{ name: 'new.patch', expected: null, contents: 'complete' }],
        async () => {},
      );
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      expect(attempts).toHaveLength(2);
      expect(await fs.readFile(target, 'utf8')).toBe('complete');
      expect((await fs.readdir(workspace)).sort()).toEqual(['.uapkg', 'new.patch']);
      expect(await fs.readdir(transactions)).toEqual([]);
    },
  );

  it.each([false, true])(
    'renames central images without hard links unless the rename crosses volumes=%s',
    async (crossVolume) => {
      const target = join(workspace, 'new.patch');
      vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' }));
      const rename = fs.rename;
      const sources: string[] = [];
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === target) {
          sources.push(String(from));
          expect(await fs.readFile(target, 'utf8')).toBe('');
          if (crossVolume && String(from).startsWith(transactions))
            throw Object.assign(new Error('across volumes'), { code: 'EXDEV' });
        }
        return rename(from, to);
      });
      const result = await writer.writeCapture(
        workspace,
        [{ name: 'new.patch', expected: null, contents: 'complete' }],
        async () => {},
      );
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      expect(sources).toHaveLength(crossVolume ? 2 : 1);
      expect(dirname(dirname(sources[0]!))).toBe(transactions);
      if (crossVolume) expect(dirname(sources[1]!)).toBe(workspace);
      expect(await fs.readFile(target, 'utf8')).toBe('complete');
      expect(await fs.readdir(transactions)).toEqual([]);
    },
  );

  it('recognizes an interrupted exclusive reservation where hard links are unavailable', async () => {
    const target = join(workspace, 'uapkg.json');
    vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('hard links unsupported'), { code: 'EPERM' }));
    const rename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === target) {
        expect(dirname(dirname(String(from)))).toBe(transactions);
        expect(await fs.readFile(from, 'utf8')).toBe('complete');
        expect(await fs.readFile(target, 'utf8')).toBe('');
        throw denied();
      }
      return rename(from, to);
    });
    const unlink = fs.unlink;
    vi.spyOn(fs, 'unlink').mockImplementation((path) => {
      if (String(path) === target) throw denied();
      return unlink(path);
    });
    expect((await writer.write(workspace, [{ name: 'uapkg.json', contents: 'complete' }])).ok).toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe('');
    vi.restoreAllMocks();
    await recoverManifestTransactions(workspace);
    expect(await fs.readdir(workspace)).toEqual(['.uapkg']);
    expect(await fs.readdir(transactions)).toEqual([]);
  });

  it('preserves an empty name if interrupted before its exclusive reservation can be identified', async () => {
    const target = join(workspace, 'uapkg.json');
    vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('hard links unsupported'), { code: 'EPERM' }));
    const write = fs.writeFile;
    vi.spyOn(fs, 'writeFile').mockImplementation((file, data, options) => {
      if (typeof file === 'string' && file.includes('.reservation-')) throw denied();
      return write(file, data, options);
    });
    const attempt = await writer.write(workspace, [{ name: 'uapkg.json', contents: 'complete' }]);
    expect(attempt.ok).toBe(false);
    vi.restoreAllMocks();
    await expect(recoverManifestTransactions(workspace)).rejects.toThrow('Move it aside and retry');
    expect(await fs.readFile(target, 'utf8')).toBe('');
    await fs.rename(target, join(workspace, 'saved'));
    await recoverManifestTransactions(workspace);
    expect(await fs.readdir(transactions)).toEqual([]);
  });

  it('leaves competing files and unattempted entries alone even when their bytes match the staged contents', async () => {
    const link = fs.link;
    vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
      await fs.writeFile(to, 'same');
      await fs.writeFile(join(workspace, 'later.patch'), 'same');
      return link(from, to);
    });
    const capture = () =>
      writer.writeCapture(
        workspace,
        [
          { name: 'new.patch', expected: null, contents: 'same' },
          { name: 'later.patch', expected: null, contents: 'same' },
        ],
        async () => {},
      );
    expect((await capture()).ok).toBe(false);
    expect(await fs.readFile(join(workspace, 'new.patch'), 'utf8')).toBe('same');
    expect(await fs.readFile(join(workspace, 'later.patch'), 'utf8')).toBe('same');
    expect(await fs.readdir(transactions)).toEqual([]);
  });

  it('writes and recovers ordinary project files via a directory junction while preserving capture safeguards', async () => {
    const linked = join(sandbox, 'linked-project');
    await fs.symlink(workspace, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const file = join(workspace, 'uapkg.json');
    expect((await writer.write(linked, [{ name: 'uapkg.json', contents: 'old' }])).ok).toBe(true);
    const interruption = interruptBeforeCleanup();
    expect((await writer.write(linked, [{ name: 'uapkg.json', contents: 'new' }])).ok).toBe(false);
    interruption.mockRestore();
    await recoverManifestTransactions(linked);
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    const refused = await writer.writeCapture(
      linked,
      [{ name: basename(file), expected: 'old', contents: 'captured' }],
      async () => {},
    );
    expect(refused.ok).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('old');
  });
});

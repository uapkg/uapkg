import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vite-plus/test';
import { clientHeaders, createClientInvocation } from '../src/index.ts';
import { deriveInstallationId } from '../src/InstallationId.ts';

const native = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../src/NativeMachineId.ts', () => ({ readRawMachineId: native }));

it('hashes the exact raw representation into the shared UUIDv8 fixture', () => {
  expect(deriveInstallationId('00112233-4455-6677-8899-aabbccddeeff')).toBe('f7d4b38d-cca1-85f8-9a64-195776bcf364');
});

it('does no identity work on import and persists a single fallback across concurrent invocations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-client-'));
  try {
    expect(native).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
    const options = { cliVersion: '1.2.3', command: 'install', distributionChannel: 'npm' as const, profileRoot: root };
    const invocations = await Promise.all(Array.from({ length: 8 }, () => createClientInvocation(options)));
    const saved = JSON.parse(await readFile(join(root, 'client.json'), 'utf8'));
    expect(native).toHaveBeenCalledTimes(8);
    expect(saved.installationId[14]).toBe('4');
    expect(new Set(invocations.map((item) => item.installationId))).toEqual(new Set([saved.installationId]));
    expect(new Set(invocations.map((item) => item.sessionId)).size).toBe(8);
    expect((await createClientInvocation(options)).installationId).toBe(saved.installationId);
    const headers = clientHeaders(invocations[0]);
    expect(headers['UAPKG-Session']).toBe(invocations[0].sessionId);
    expect(Object.values(headers)).not.toContain(saved.installationId);
    expect(headers).not.toHaveProperty('UAPKG-Launcher-Version');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

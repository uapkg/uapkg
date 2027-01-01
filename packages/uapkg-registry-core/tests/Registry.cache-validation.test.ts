import type { RegistryIdentifier, UnixTimestamp } from '@uapkg/common-schema';
import {
  createCacheCorruptDiagnostic,
  createCacheIdentifierCollisionDiagnostic,
  createLockAcquisitionFailedDiagnostic,
  fail,
  ok,
  type Result,
} from '@uapkg/diagnostics';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { Registry, RegistryLock } from '../src/index.ts';
import type { RegistryCacheState } from '../src/registry/RegistryCacheValidator.ts';

const registryId = 'a'.repeat(64) as RegistryIdentifier;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Registry cache validation boundaries', () => {
  it('reports the requested alias for each caller sharing a timed-out sync', async () => {
    const diagnostic = createLockAcquisitionFailedDiagnostic({
      registryName: 'official',
      lockPath: '.lock',
      waitedMs: 60_000,
      timeoutMs: 60_000,
      ownerPid: 123,
      ownerChanges: 0,
      ownerTimeoutMs: 60_000,
      maxWaitMs: 120_000,
      timeoutReason: 'no-progress',
    });
    const acquire = vi.spyOn(RegistryLock.prototype, 'acquire').mockResolvedValue(fail([diagnostic]));
    const { registry, update } = createHarness([ok({ initialized: false })]);
    const aliases = ['official', 'studio'];
    const results = await Promise.all(aliases.map((alias) => registry.getPackageManifest('coin', alias)));
    for (const [i, result] of results.entries()) {
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            message: expect.stringContaining(`"${aliases[i]}"`),
            data: { ...diagnostic.data, registryName: aliases[i] },
          },
        ],
      });
    }
    expect(acquire).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });
  it('rechecks incomplete metadata under the writer lock and reuses a completed clone', async () => {
    const acquire = vi.spyOn(RegistryLock.prototype, 'acquire').mockResolvedValue(ok(true));
    const release = vi.spyOn(RegistryLock.prototype, 'release').mockResolvedValue(ok(undefined));
    const { registry, inspect, update } = createHarness([
      fail([createCacheCorruptDiagnostic('/cache', 'no metadata yet')]),
      ok({ initialized: true, lastRegistrySyncAt: Math.floor(Date.now() / 1000) as UnixTimestamp }),
    ]);
    await expect(registry.ensureUpToDate()).resolves.toMatchObject({ ok: true, value: 'AlreadyFresh' });
    expect(acquire).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledWith(60_000, {
      registryName: 'official',
      maxWaitMs: 120_000,
      accessWaitMs: 10_000,
    });
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });

  it('reports persistent corruption under the lock without modifying the repository', async () => {
    vi.spyOn(RegistryLock.prototype, 'acquire').mockResolvedValue(ok(true));
    const release = vi.spyOn(RegistryLock.prototype, 'release').mockResolvedValue(ok(undefined));
    const corrupt = fail([createCacheCorruptDiagnostic('/cache', 'missing metadata')]);
    const { registry, inspect, update } = createHarness([corrupt, corrupt]);
    await expect(registry.ensureUpToDate()).resolves.toEqual(corrupt);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects an invalid cache before TTL evaluation or Git mutation', async () => {
    const collision = fail([createCacheIdentifierCollisionDiagnostic('/cache', registryId, 'b'.repeat(64))]);
    const { registry, inspect, update } = createHarness([collision]);
    const acquire = vi.spyOn(RegistryLock.prototype, 'acquire');

    const result = await registry.ensureUpToDate();

    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe('CACHE_IDENTIFIER_COLLISION');
    expect(inspect).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('revalidates under the update lock and stops before Git mutation', async () => {
    vi.spyOn(RegistryLock.prototype, 'acquire').mockResolvedValue(ok(true));
    vi.spyOn(RegistryLock.prototype, 'release').mockResolvedValue(ok(undefined));
    const collision = fail([createCacheIdentifierCollisionDiagnostic('/cache', registryId, 'b'.repeat(64))]);
    const { registry, inspect, update } = createHarness([ok({ initialized: false }), collision]);

    const result = await registry.ensureUpToDate();

    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe('CACHE_IDENTIFIER_COLLISION');
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  });
});

function createHarness(inspections: Result<RegistryCacheState>[]) {
  const registry = Registry.create(
    'official',
    {
      type: 'git',
      url: 'https://github.com/uapkg/registry.git',
      ref: { type: 'branch', value: 'main' },
    },
    registryId,
    'cache-validation-test',
    'git',
    3_600,
  );
  const inspect = vi.fn<() => Promise<Result<RegistryCacheState>>>();
  for (const inspection of inspections) {
    inspect.mockResolvedValueOnce(inspection);
  }
  const update = vi.fn(async () => ok(undefined));
  const internals = registry as unknown as {
    cacheValidator: { inspect: typeof inspect };
    updater: { update: typeof update };
  };
  internals.cacheValidator = { inspect };
  internals.updater = { update };

  return { registry, inspect, update };
}

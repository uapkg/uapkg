import { existsSync, type WriteStream } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { createArchiveWriteStream } from '@uapkg/common';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { downloadRetryDelay } from '../src/core/DownloadRetry.ts';
import { DownloadFailure, PackageDownloader } from '../src/core/PackageDownloader.ts';

vi.mock(import('node:fs/promises'), async (load) => {
  const io = await load();
  return { ...io, mkdir: vi.fn(io.mkdir) as typeof io.mkdir };
});
vi.mock(import('@uapkg/common'), async (load) => {
  const common = await load();
  return { ...common, createArchiveWriteStream: vi.fn(common.createArchiveWriteStream) };
});
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

const downloader = new PackageDownloader();
const url = 'https://example.test/pkg.tgz?sig=SECRET#SECRET';
const options = { retries: 2, timeoutMs: 5000 };
const download = () => downloader.download('pkg', url, options);
const failure = (code: string) => Object.assign(new Error('SECRET'), { code });

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('bounds jitter across the configured retry sequence', () => {
  const random = vi.spyOn(Math, 'random');
  for (const [attempt, start, end] of [
    [1, 100, 200],
    [2, 250, 500],
    [3, 500, 1000],
    [100, 15000, 30000],
  ] as const) {
    random.mockReturnValueOnce(0).mockReturnValueOnce(0.999999);
    expect(downloadRetryDelay(attempt)).toBe(start);
    expect(downloadRetryDelay(attempt)).toBe(end);
  }
});

it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT'])(
  'paces nested %s failures, reporting only the final attempt and allowlisted cause',
  async (code) => {
    const error = new TypeError('Authorization: SECRET', { cause: new AggregateError([failure(code)], 'SECRET') });
    const fetch = vi.fn().mockRejectedValue(error);
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const result = await download();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.mocked(sleep).mock.calls).toEqual([[100], [250]]);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([
      {
        code: 'DOWNLOAD_FAILED',
        data: { attempt: 3, stage: 'request', errorCode: code, retryable: true, url: 'https://example.test/pkg.tgz' },
      },
      { code: 'NETWORK_RETRIES_EXHAUSTED', data: { attempts: 3 } },
    ]);
    expect(result.diagnostics[0]?.message).toContain(code);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  },
);

it('suppresses raw errors and unrecognized codes and never waits with retries disabled', async () => {
  const fetch = vi.fn().mockRejectedValue(failure('SECRET'));
  vi.stubGlobal('fetch', fetch);
  const result = await downloader.download('pkg', url, { ...options, retries: 0 });
  expect(fetch).toHaveBeenCalledOnce();
  expect(sleep).not.toHaveBeenCalled();
  expect(result.diagnostics).toMatchObject([{ code: 'DOWNLOAD_FAILED', data: { stage: 'request', attempt: 1 } }]);
  expect(result.diagnostics[0]?.data).not.toHaveProperty('errorCode');
  expect(JSON.stringify(result)).not.toContain('SECRET');
});

it.each(['CERT_HAS_EXPIRED', 'ENOTFOUND', 'EPERM'])('does not retry permanent %s errors', async (code) => {
  const fetch = vi.fn().mockRejectedValue(new TypeError('SECRET', { cause: failure(code) }));
  vi.stubGlobal('fetch', fetch);
  const result = await download();
  expect(result.diagnostics).toMatchObject([
    { code: 'DOWNLOAD_FAILED', data: { errorCode: code, attempt: 1, retryable: false } },
  ]);
  expect(sleep).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([408, 429, 500, 502, 503, 504])('recovers from HTTP %i and respects Retry-After', async (status) => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('SECRET', { status, headers: { 'retry-after': '1' } }))
    .mockResolvedValueOnce(new Response('archive'));
  vi.stubGlobal('fetch', fetch);
  const result = await download();
  if (!result.ok) throw new Error(JSON.stringify(result));
  await unlink(result.value.tempPath);
  expect(result.diagnostics).toEqual([]);
  expect(vi.mocked(sleep).mock.calls).toEqual([[1000]]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  ['Thu, 01 Jan 1970 00:00:04 GMT', 3000],
  ['Thu, 01 Jan 1970 00:00:00 GMT', 100],
  ['0', 100],
  ['-1', 100],
  ['SECRET', 100],
  ['30', 30000],
] as const)('handles a Retry-After value of %s, then stops at a permanent error', async (header, delay) => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': header } }))
    .mockResolvedValueOnce(new Response('SECRET', { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const result = await download();
  expect(vi.mocked(sleep).mock.calls).toEqual([[delay]]);
  expect(result.diagnostics).toMatchObject([
    { code: 'DOWNLOAD_HTTP_STATUS', data: { status: 403, attempt: 2, retryable: false } },
  ]);
  expect(JSON.stringify(result)).not.toContain('SECRET');
});

it.each(['31', '9999999999999999999'])(
  'does not retry earlier than an excessive server delay of %s',
  async (header) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503, headers: { 'retry-after': header } })),
    );
    const result = await download();
    expect(sleep).not.toHaveBeenCalled();
    expect(result.diagnostics).toMatchObject([
      { code: 'DOWNLOAD_HTTP_STATUS', data: { attempt: 1, retryable: false } },
    ]);
  },
);

it('reports temp directory failures before the first request', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  vi.mocked(mkdir).mockRejectedValueOnce(failure('EACCES'));
  const result = await download();
  expect(fetch).not.toHaveBeenCalled();
  expect(sleep).not.toHaveBeenCalled();
  expect(result.diagnostics).toMatchObject([
    { code: 'DOWNLOAD_FAILED', data: { stage: 'prepare', errorCode: 'EACCES', retryable: false } },
  ]);
  expect(JSON.stringify(result)).not.toContain('SECRET');
});

it.each(['ENOSPC', 'EACCES', 'EROFS', 'SECRET'])(
  'stops after a local %s write failure even if the input stream also errors',
  async (code) => {
    vi.mocked(createArchiveWriteStream).mockImplementationOnce(
      () =>
        new Writable({
          write(_chunk, _encoding, done) {
            done(failure(code));
          },
        }) as WriteStream,
    );
    const fetch = vi.fn(async () => new Response('partial'));
    vi.stubGlobal('fetch', fetch);
    const result = await download();
    expect(result.diagnostics).toMatchObject([
      { code: 'DOWNLOAD_FAILED', data: { stage: 'write', retryable: false, attempt: 1 } },
    ]);
    if (code !== 'SECRET') expect(result.diagnostics[0]?.data).toHaveProperty('errorCode', code);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(fetch).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  },
);

it('removes an incomplete file before the retry and restarts progress from zero', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('bad', { headers: { 'content-length': '10' } }))
    .mockImplementationOnce(() => {
      const [previous] = vi.mocked(createArchiveWriteStream).mock.calls[0]!;
      expect(existsSync(previous)).toBe(false);
      return new Response('good');
    });
  vi.stubGlobal('fetch', fetch);
  const progress: number[][] = [];
  const result = await downloader.download('pkg', url, options, (bytes, _total, attempt) =>
    progress.push([attempt, bytes]),
  );
  if (!result.ok) throw new Error(JSON.stringify(result));
  try {
    expect(await readFile(result.value.tempPath, 'utf8')).toBe('good');
    expect(progress).toEqual([
      [1, 3],
      [2, 4],
    ]);
    expect(sleep).toHaveBeenCalledOnce();
  } finally {
    await unlink(result.value.tempPath);
  }
});

it('preserves response stream failures across throwing archive callbacks', async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('SECRET', { cause: failure('UND_ERR_SOCKET') }));
          },
        }),
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const result = downloader.downloadOrThrow('pkg', url, options);
  await expect(result).rejects.toBeInstanceOf(DownloadFailure);
  await expect(result).rejects.toMatchObject({
    diagnostics: [
      { code: 'DOWNLOAD_FAILED', data: { stage: 'response', attempt: 3, errorCode: 'UND_ERR_SOCKET' } },
      { code: 'NETWORK_RETRIES_EXHAUSTED' },
    ],
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const [path] of vi.mocked(createArchiveWriteStream).mock.calls) expect(existsSync(path)).toBe(false);
});

it('three simultaneous downloads wait independently before retrying a saturated listener', async () => {
  const gates: Array<() => void> = [];
  vi.mocked(sleep).mockImplementation(() => new Promise<void>((resume) => gates.push(resume)));
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(failure('ECONNREFUSED'))
    .mockRejectedValueOnce(failure('ECONNREFUSED'))
    .mockRejectedValueOnce(failure('ECONNREFUSED'))
    .mockImplementation(async () => new Response('complete'));
  vi.stubGlobal('fetch', fetch);
  const pending = [download(), download(), download()];
  await vi.waitFor(() => expect(gates).toHaveLength(3));
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const resume of gates) resume();
  for (const result of await Promise.all(pending)) {
    if (!result.ok) throw new Error(JSON.stringify(result));
    await unlink(result.value.tempPath);
    expect(result.diagnostics).toEqual([]);
  }
  expect(fetch).toHaveBeenCalledTimes(6);
});

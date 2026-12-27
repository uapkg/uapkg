import { randomUUID } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createArchiveWriteStream } from '@uapkg/common';
import {
  createDownloadFailedDiagnostic,
  createDownloadHttpStatusDiagnostic,
  createNetworkRetriesExhaustedDiagnostic,
  createNetworkTimeoutDiagnostic,
  DiagnosticBag,
  type DownloadFailedDiagnostic,
  type DownloadHttpStatusDiagnostic,
  type NetworkTimeoutDiagnostic,
  TransactionFailure,
  ok,
  type Result,
} from '@uapkg/diagnostics';
import { downloadRetryDelay, responseRetry, transferError } from '#installer/core/DownloadRetry.ts';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const GITHUB_API_VERSION = '2026-03-10';
const GITHUB_ASSET_API_PATH =
  /^\/repos\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}\/releases\/assets\/[1-9]\d*$/;

class DownloadPolicyError extends Error {}

type AttemptFailure = DownloadFailedDiagnostic | DownloadHttpStatusDiagnostic | NetworkTimeoutDiagnostic;

/** Preserve transfer diagnostics across throwing snapshot and shard callbacks. */
export class DownloadFailure extends TransactionFailure {}

/**
 * Progress callback fired on every received chunk.
 */
export type DownloadProgress = (bytesDone: number, bytesTotal: number | undefined, attempt: number) => void;

export interface DownloadOptions {
  readonly retries: number;
  readonly timeoutMs: number;
}

export interface DownloadResult {
  readonly tempPath: string;
  readonly bytesTotal?: number;
  /** Exact number of bytes written to the temp file. */
  readonly bytesDownloaded: number;
}

/** Stream an HTTP(S) archive to a private temp file, retrying only transient failures. */
export class PackageDownloader {
  async downloadOrThrow(packageName: string, url: string, options: DownloadOptions): Promise<DownloadResult> {
    const result = await this.download(packageName, url, options);
    if (!result.ok) throw new DownloadFailure(result.diagnostics);
    return result.value;
  }

  async download(
    packageName: string,
    url: string,
    options: DownloadOptions,
    onProgress?: DownloadProgress,
  ): Promise<Result<DownloadResult>> {
    const retries = Number.isSafeInteger(options.retries) ? Math.max(0, options.retries) : 0;
    const diagnosticUrl = this.diagnosticUrl(url);
    const dir = join(tmpdir(), 'uapkg-installer');
    try {
      await mkdir(dir, { recursive: true });
    } catch (error) {
      return new DiagnosticBag()
        .add(
          createDownloadFailedDiagnostic({
            packageName,
            url: diagnosticUrl,
            attempt: 1,
            ...transferError(error, 'prepare'),
          }),
        )
        .toFailure();
    }

    for (let attempt = 1; ; attempt++) {
      const tempPath = join(dir, `${packageName.replace(/[^a-z0-9-_]/gi, '_')}-${randomUUID()}.tgz`);
      const result = await this.attempt(
        url,
        tempPath,
        { packageName, url: diagnosticUrl, attempt },
        options.timeoutMs,
        onProgress,
      );
      if (!('code' in result)) return ok(result);
      if (!result.data.retryable || attempt > retries) {
        const bag = new DiagnosticBag().add(result);
        if (result.data.retryable && retries > 0) {
          bag.add(createNetworkRetriesExhaustedDiagnostic(packageName, diagnosticUrl, attempt));
        }
        return bag.toFailure();
      }
      const retryAfterMs = result.code === 'DOWNLOAD_HTTP_STATUS' ? result.data.retryAfterMs : undefined;
      await sleep(downloadRetryDelay(attempt, retryAfterMs));
    }
  }

  private async attempt(
    url: string,
    tempPath: string,
    context: { packageName: string; url: string; attempt: number },
    timeoutMs: number,
    onProgress?: DownloadProgress,
  ): Promise<DownloadResult | AttemptFailure> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response | undefined;
    let input: Readable | undefined;
    let stage: 'request' | 'response' | 'write' = 'request';
    let origin: 'response' | 'write' | undefined;
    try {
      response = await this.fetchFollowingRedirects(url, controller.signal);
      stage = 'response';
      if (!response.ok) {
        await this.cancelResponseBody(response);
        return createDownloadHttpStatusDiagnostic({
          ...context,
          status: response.status,
          stage,
          ...responseRetry(response.status, response.headers),
        });
      }
      if (!response.body) {
        return createDownloadFailedDiagnostic({
          ...context,
          stage,
          reason: 'response body is missing',
          retryable: false,
        });
      }

      const contentEncoding = response.headers.get('content-encoding');
      const reportsDecodedLength = contentEncoding === null || contentEncoding.trim().toLowerCase() === 'identity';
      const totalHeader = reportsDecodedLength ? response.headers.get('content-length') : null;
      const parsedTotal = totalHeader !== null && /^\d+$/.test(totalHeader) ? Number(totalHeader) : undefined;
      const bytesTotal = parsedTotal !== undefined && Number.isSafeInteger(parsedTotal) ? parsedTotal : undefined;
      let bytesDone = 0;

      const progressStream = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytesDone += chunk.length;
          onProgress?.(bytesDone, bytesTotal, context.attempt);
          callback(null, chunk);
        },
      });

      input = Readable.fromWeb(response.body);
      stage = 'write';
      const output = createArchiveWriteStream(tempPath);
      // pipeline destroys both streams on error. Record the originating end
      // before its error can be propagated to the other one.
      input.once('error', () => {
        origin ??= 'response';
      });
      output.once('error', () => {
        origin ??= 'write';
      });
      stage = 'response';
      await pipeline(input, progressStream, output);
      if (bytesTotal !== undefined && bytesTotal !== bytesDone) {
        await this.safeUnlink(tempPath);
        return createDownloadFailedDiagnostic({
          ...context,
          stage,
          reason: 'Incomplete response body',
          retryable: true,
        });
      }
      return { tempPath, bytesTotal, bytesDownloaded: bytesDone };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      clearTimeout(timer);
      input?.destroy();
      if (response && !response.body?.locked) await this.cancelResponseBody(response);
      await this.safeUnlink(tempPath);
      if (error instanceof DownloadPolicyError) {
        return createDownloadFailedDiagnostic({ ...context, stage: 'policy', reason: error.message, retryable: false });
      }
      const failedStage = origin ?? stage;
      if (timedOut && failedStage !== 'write') {
        return createNetworkTimeoutDiagnostic({
          ...context,
          stage: failedStage,
          timeoutSeconds: timeoutMs / 1000,
          errorCode: 'ETIMEDOUT',
          retryable: true,
        });
      }
      return createDownloadFailedDiagnostic({ ...context, ...transferError(error, failedStage) });
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchFollowingRedirects(rawUrl: string, signal: AbortSignal): Promise<Response> {
    let current = this.parseInitialUrl(rawUrl);
    const allowHttp = current.protocol === 'http:';
    const visited = new Set<string>();

    for (let redirects = 0; ; redirects++) {
      this.assertAllowedUrl(current, allowHttp);
      const requestUrl = new URL(current);
      requestUrl.hash = '';
      const requestKey = requestUrl.href;
      if (visited.has(requestKey)) {
        throw new DownloadPolicyError('redirect loop detected');
      }
      visited.add(requestKey);

      const response = await fetch(requestUrl, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: this.headersFor(requestUrl),
        signal,
      });

      if (!REDIRECT_STATUSES.has(response.status)) return response;

      if (redirects >= MAX_REDIRECTS) {
        await this.cancelResponseBody(response);
        throw new DownloadPolicyError(`redirect limit of ${MAX_REDIRECTS} exceeded`);
      }

      const location = response.headers.get('location');
      if (!location) {
        await this.cancelResponseBody(response);
        throw new DownloadPolicyError(`HTTP ${response.status} redirect is missing a Location header`);
      }

      let next: URL;
      try {
        next = new URL(location, requestUrl);
      } catch {
        await this.cancelResponseBody(response);
        throw new DownloadPolicyError(`HTTP ${response.status} redirect has an invalid Location header`);
      }

      try {
        this.assertAllowedUrl(next, allowHttp);
      } catch (err) {
        await this.cancelResponseBody(response);
        throw err;
      }
      await this.cancelResponseBody(response);
      current = next;
    }
  }

  private parseInitialUrl(rawUrl: string): URL {
    try {
      const parsed = new URL(rawUrl);
      this.assertAllowedUrl(parsed, parsed.protocol === 'http:');
      return parsed;
    } catch (err) {
      if (err instanceof DownloadPolicyError) throw err;
      throw new DownloadPolicyError('artifact URL is invalid');
    }
  }

  private assertAllowedUrl(url: URL, allowHttp: boolean): void {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new DownloadPolicyError('artifact URL scheme is not supported. Use HTTP or HTTPS');
    }
    if (url.protocol === 'http:' && !allowHttp) {
      throw new DownloadPolicyError('HTTPS artifact URL cannot redirect to HTTP');
    }
    if (url.username || url.password) {
      throw new DownloadPolicyError('artifact URL must not contain credentials');
    }
  }

  private headersFor(url: URL): Record<string, string> | undefined {
    if (!this.isLegacyGitHubAssetApiUrl(url)) return undefined;
    return {
      Accept: 'application/octet-stream',
      'User-Agent': 'uapkg-installer',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
    };
  }

  private isLegacyGitHubAssetApiUrl(url: URL): boolean {
    return (
      url.protocol === 'https:' &&
      url.hostname === 'api.github.com' &&
      url.port === '' &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === '' &&
      GITHUB_ASSET_API_PATH.test(url.pathname)
    );
  }

  private async cancelResponseBody(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      /* best-effort */
    }
  }

  private diagnosticUrl(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin + parsed.pathname;
    } catch {
      // Never echo invalid input or a signed redirect target.
    }
    return '[invalid artifact URL]';
  }

  private async safeUnlink(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch {
      /* best-effort */
    }
  }
}

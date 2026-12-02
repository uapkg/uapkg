import { renameSync, unlinkSync, utimesSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { clientHeaders } from '@uapkg/client';
import { parseRetryDeadline, recordTelemetryRateLimit, telemetryRetryAt } from '#session/cooldown.ts';
import { ENGINE_READ_FAILED } from '#session/engineAgent.ts';
import { discardPending, MAX_AGE, pendingFiles, queueDirectory, readBatch } from '#session/queue.ts';

export interface SenderOptions {
  profileRoot: string;
  cwd: string;
  apiOrigin: string;
  enabled: (cwd: string) => boolean;
  fetch?: typeof fetch;
  collectEngineAgent?: (signal: AbortSignal) => Promise<string>;
}

function discardBefore(options: SenderOptions, retryAt: number): void {
  const origin = new URL(options.apiOrigin).origin;
  discardPending(
    options.profileRoot,
    (_cwd, startedAt, sourceOrigin) =>
      (sourceOrigin !== undefined && sourceOrigin !== origin) || Date.parse(startedAt) >= retryAt,
  );
}

/** Only the private sender process executes this loop. Open journals belong to
 * live foregrounds until their IPC channel closes. Never adopt another live session. */
export async function runSessionSender(sessionId: string, options: SenderOptions): Promise<void> {
  if (!/^[a-f\d-]{36}$/i.test(sessionId) || !process.send) return;
  const directory = queueDirectory(options.profileRoot);
  const failures = new Map<string, number>();
  let finished = !process.connected;
  let wake = true;
  let signal: (() => void) | undefined;
  function notify() {
    wake = true;
    signal?.();
  }
  function disconnect() {
    finished = true;
    notify();
  }
  process.on('message', notify);
  process.on('disconnect', disconnect);
  const controller = new AbortController();
  let discovery: Promise<string> | undefined;
  try {
    for (;;) {
      if (!options.enabled(options.cwd)) {
        discardPending(options.profileRoot, options.enabled);
        return;
      }
      const retryAt = telemetryRetryAt(options.profileRoot, options.apiOrigin);
      if (Date.now() < retryAt) {
        if (Number.isFinite(retryAt)) discardBefore(options, retryAt);
        return;
      }
      discovery ??=
        options.collectEngineAgent?.(controller.signal).catch(() => ENGINE_READ_FAILED) ??
        Promise.resolve(ENGINE_READ_FAILED);
      const finalPass = finished;
      wake = false;
      const engineAgent = finalPass ? await discovery : undefined;
      if (finalPass && !options.enabled(options.cwd)) {
        discardPending(options.profileRoot, options.enabled);
        return;
      }
      const files = pendingFiles(directory, finalPass ? sessionId : undefined, options.apiOrigin, engineAgent);
      // Wait for each response so a 429 stops the next batch, even within one session.
      for (const file of files) {
        if (failures.has(file)) continue;
        const result = await deliver(file, options);
        if (result === 'rate_limited') return;
        if (result !== undefined) failures.set(file, result);
      }
      if (finalPass) {
        // Give transient transport failures one short retry in the detached child.
        const retry = [...failures].filter(([, wait]) => wait <= 1_000);
        if (retry.length) {
          await delay(Math.max(250, ...retry.map(([, wait]) => wait)));
          if (options.enabled(options.cwd)) {
            for (const [file] of retry) {
              if ((await deliver(file, options)) === 'rate_limited') return;
            }
          } else discardPending(options.profileRoot, options.enabled);
        }
        return;
      }
      if (!wake)
        await new Promise<void>((resolve) => {
          signal = resolve;
        });
      signal = undefined;
    }
  } finally {
    controller.abort();
    process.off('message', notify);
    process.off('disconnect', disconnect);
    if (process.connected) process.disconnect?.();
  }
}

async function deliver(file: string, options: SenderOptions): Promise<number | 'rate_limited' | undefined> {
  const claim = file.replace(/\.ready$/, '.busy');
  try {
    renameSync(file, claim);
    const now = new Date();
    utimesSync(claim, now, now);
  } catch {
    return;
  }
  let result: number | 'rate_limited' | undefined;
  let startedAt = 0;
  try {
    const batch = readBatch(claim, options.enabled, options.apiOrigin);
    if (!batch) return;
    startedAt = Date.parse(batch.startedAt);
    const retryAt = telemetryRetryAt(options.profileRoot, options.apiOrigin);
    const now = Date.now();
    if (now < retryAt) {
      if (Number.isFinite(retryAt)) discardBefore(options, retryAt);
      return 'rate_limited';
    }
    if (!Number.isFinite(startedAt) || startedAt < retryAt || now - startedAt > MAX_AGE) return;
    try {
      const response = await (options.fetch ?? fetch)(new URL('/v1/telemetry/sessions', options.apiOrigin), {
        method: 'POST',
        headers: { ...clientHeaders(batch), 'Content-Type': 'application/json' },
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(3_000),
        body: JSON.stringify(batch),
      });
      if (response.status === 429) {
        result = 'rate_limited';
        const until = recordTelemetryRateLimit(
          options.profileRoot,
          options.apiOrigin,
          response.headers.get('retry-after'),
        );
        discardBefore(options, until);
      } else if (response.status === 408 || response.status >= 500) {
        const raw = response.headers.get('retry-after');
        const receivedAt = Date.now();
        const deadline = parseRetryDeadline(raw, receivedAt);
        result = deadline !== undefined ? Math.min(MAX_AGE, deadline - receivedAt) : 250;
      } else if (response.status >= 200 && response.status < 300 && response.status !== 204) result = 250;
      await response.body?.cancel().catch(() => {});
    } catch {
      result ??= 250;
    }
  } catch {
    /* Malformed or expired journal. */
  } finally {
    try {
      if (typeof result !== 'number' || startedAt < telemetryRetryAt(options.profileRoot, options.apiOrigin))
        unlinkSync(claim);
      else {
        const nextAttempt = new Date(Date.now() + result);
        utimesSync(claim, nextAttempt, nextAttempt);
        renameSync(claim, file);
      }
    } catch {
      /* An opt-out can discard the queue during submission. */
    }
  }
  return result;
}

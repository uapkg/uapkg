import { renameSync, unlinkSync, utimesSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { clientHeaders } from '@uapkg/client';
import { discardPending, MAX_AGE, pendingFiles, queueDirectory, readBatch } from '#session/queue.ts';

export interface SenderOptions {
  profileRoot: string;
  cwd: string;
  apiOrigin: string;
  enabled: (cwd: string) => boolean;
  fetch?: typeof fetch;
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
  try {
    for (;;) {
      if (!options.enabled(options.cwd)) {
        discardPending(options.profileRoot, options.enabled);
        return;
      }
      const finalPass = finished;
      wake = false;
      const files = pendingFiles(directory, finalPass ? sessionId : undefined);
      // A maximum of four requests share a bounded timeout. The final journal can be
      // handed off while another batch is in flight, independently of the CLI process.
      for (let i = 0; i < files.length; i += 4) {
        const jobs = files.slice(i, i + 4).filter((file) => !failures.has(file));
        await Promise.all(
          jobs.map(async (file) => {
            const wait = await deliver(file, options);
            if (wait !== undefined) failures.set(file, wait);
          }),
        );
      }
      if (finalPass) {
        // Retry once within a bounded grace period. Longer Retry-After values leave
        // the batch for a future invocation.
        const retry = [...failures].filter(([, wait]) => wait <= 1_000);
        if (retry.length) {
          await delay(Math.max(250, ...retry.map(([, wait]) => wait)));
          if (options.enabled(options.cwd)) await Promise.all(retry.map(([file]) => deliver(file, options)));
          else discardPending(options.profileRoot, options.enabled);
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
    process.off('message', notify);
    process.off('disconnect', disconnect);
    if (process.connected) process.disconnect?.();
  }
}

async function deliver(file: string, options: SenderOptions): Promise<number | undefined> {
  const claim = file.replace(/\.ready$/, '.busy');
  try {
    renameSync(file, claim);
    const now = new Date();
    utimesSync(claim, now, now);
  } catch {
    return;
  }
  let tryAgain: number | undefined;
  try {
    const batch = readBatch(claim, options.enabled);
    if (!batch || Date.now() - Date.parse(batch.startedAt) > MAX_AGE) return;
    try {
      const response = await (options.fetch ?? fetch)(new URL('/v1/telemetry/sessions', options.apiOrigin), {
        method: 'POST',
        headers: { ...clientHeaders(batch), 'Content-Type': 'application/json' },
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(3_000),
        body: JSON.stringify(batch),
      });
      if (response.status === 429 || response.status === 408 || response.status >= 500) {
        const raw = response.headers.get('retry-after');
        const requested = raw && /^\d+$/.test(raw) ? Number(raw) * 1_000 : raw ? Date.parse(raw) - Date.now() : NaN;
        tryAgain = Number.isFinite(requested) ? Math.min(MAX_AGE, Math.max(0, requested)) : 250;
      } else if (response.status >= 200 && response.status < 300 && response.status !== 204) tryAgain = 250;
      await response.body?.cancel();
    } catch {
      tryAgain = 250;
    }
  } catch {
    /* Malformed or expired journal. */
  } finally {
    try {
      if (tryAgain === undefined) unlinkSync(claim);
      else {
        const nextAttempt = new Date(Date.now() + tryAgain);
        utimesSync(claim, nextAttempt, nextAttempt);
        renameSync(claim, file);
      }
    } catch {
      /* An opt-out can discard the queue during submission. */
    }
  }
  return tryAgain;
}

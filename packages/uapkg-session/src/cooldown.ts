import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_RATE_LIMIT_DELAY = 60_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

function directory(profileRoot: string, apiOrigin: string): string {
  const origin = Buffer.from(new URL(apiOrigin).origin).toString('base64url');
  return join(profileRoot, 'sessions', 'cooldown', origin);
}

function deadlines(path: string): number[] {
  return readdirSync(path)
    .filter((name) => /^[1-9]\d{0,15}$/.test(name))
    .map(Number)
    .filter((value) => value <= MAX_DATE_MS);
}

/** An expired deadline still identifies old session data to discard. */
export function telemetryRetryAt(profileRoot: string, apiOrigin: string): number {
  try {
    return deadlines(directory(profileRoot, apiOrigin)).reduce((latest, value) => Math.max(latest, value), 0);
  } catch (error) {
    // An absent cooldown is normal. If the profile is unreadable, suppress telemetry.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : Infinity;
  }
}

/** Check immediately at startup and publication. During event collection, poll
 * at most once a second so a burst of events cannot cause a burst of file reads. */
export function createSessionCooldownCheck(profileRoot: string, apiOrigin: string, startedAt = performance.timeOrigin) {
  let allowed = true;
  let nextCheck = -Infinity;
  return (refresh = false): boolean => {
    const now = performance.now();
    if (allowed && (refresh || now >= nextCheck)) {
      allowed = startedAt >= telemetryRetryAt(profileRoot, apiOrigin);
      nextCheck = now + 1000;
    }
    return allowed;
  };
}

/** Interpret either HTTP Retry-After representation as a wall-clock deadline. */
export function parseRetryDeadline(value: string | null, now: number): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const timestamp = /^\d+$/.test(raw) ? now + Number(raw) * 1000 : /[a-z]/i.test(raw) ? Date.parse(raw) : NaN;
  return Number.isSafeInteger(timestamp) && timestamp <= MAX_DATE_MS ? Math.max(now, timestamp) : undefined;
}

export function recordTelemetryRateLimit(profileRoot: string, apiOrigin: string, retryAfter: string | null): number {
  const now = Date.now();
  const until = Math.max(now + 1, parseRetryDeadline(retryAfter, now) ?? now + DEFAULT_RATE_LIMIT_DELAY);
  try {
    const path = directory(profileRoot, apiOrigin);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    // Publish the deadline atomically. Concurrent senders can only delete markers
    // after observing a later one, so a shorter 429 can never shorten the cooldown.
    try {
      writeFileSync(join(path, String(until)), '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const entries = deadlines(path);
    const latest = entries.reduce((previous, value) => Math.max(previous, value), until);
    for (const entry of entries) {
      if (entry < latest) {
        try {
          unlinkSync(join(path, String(entry)));
        } catch {
          // Another sender can compact the same marker.
        }
      }
    }
    return latest;
  } catch {
    // The current sender still drops its work when the filesystem cannot persist the deadline.
    return until;
  }
}

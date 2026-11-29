import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  createSessionCooldownCheck,
  parseRetryDeadline,
  recordTelemetryRateLimit,
  telemetryRetryAt,
} from '../src/cooldown.ts';

const api = 'https://api.uapkg.dev';
const now = Date.UTC(2026, 10, 29);
const day = 24 * 60 * 60 * 1000;
let profile: string;

beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'uapkg-cooldown-'));
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(profile, { recursive: true, force: true });
});

describe('telemetry cooldown', () => {
  it('retains the longest observed deadline across senders, then uses it to identify stale sessions', () => {
    expect(telemetryRetryAt(profile, api)).toBe(0);
    const deadline = now + 30 * day;
    expect(recordTelemetryRateLimit(profile, api, '2592000')).toBe(deadline);
    vi.setSystemTime(now + 10_000);
    expect(recordTelemetryRateLimit(profile, api, '5')).toBe(deadline);
    expect(telemetryRetryAt(profile, api)).toBe(deadline);
    expect(telemetryRetryAt(profile, 'https://api-dev.uapkg.dev')).toBe(0);
    expect(telemetryRetryAt(profile, 'https://api.uapkg.dev:443/')).toBe(deadline);
    vi.setSystemTime(deadline + 1000);
    expect(telemetryRetryAt(profile, api)).toBe(deadline);
  });

  it('honors dates and delay seconds, with a one-minute fallback for unusable 429 values', () => {
    expect(parseRetryDeadline(new Date(now + day).toUTCString(), now)).toBe(now + day);
    expect(parseRetryDeadline(' 30 ', now)).toBe(now + 30_000);
    expect(parseRetryDeadline(new Date(now - day).toUTCString(), now)).toBe(now);
    for (const header of [null, '', 'not a date', '-1', '10000000000000000000000000000']) {
      expect(parseRetryDeadline(header, now)).toBeUndefined();
      expect(recordTelemetryRateLimit(profile, api, header)).toBe(now + 60_000);
    }
  });

  it('polls during collection and always refreshes before publishing an older invocation', () => {
    const collecting = createSessionCooldownCheck(profile, api, now);
    const finishing = createSessionCooldownCheck(profile, api, now);
    expect(collecting()).toBe(true);
    expect(finishing()).toBe(true);
    recordTelemetryRateLimit(profile, api, '10');
    expect(collecting()).toBe(true);
    expect(finishing(true)).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(collecting()).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(collecting(true)).toBe(false);
    expect(createSessionCooldownCheck(profile, api, Date.now())()).toBe(true);
  });
});

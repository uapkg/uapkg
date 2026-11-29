import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createConfig, isTelemetryEnabled } from '../src/index.ts';

describe('telemetry config', () => {
  let root: string;
  let profile: string;
  let project: string;
  let nested: string;
  let other: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uapkg-scope-'));
    profile = join(root, 'profile');
    project = join(root, 'one');
    nested = join(project, 'plugins', 'nested');
    other = join(root, 'two');
    mkdirSync(profile);
    mkdirSync(join(project, '.uapkg'), { recursive: true });
    mkdirSync(join(nested, '.uapkg'), { recursive: true });
    mkdirSync(other);
    for (const directory of [project, other]) writeFileSync(join(directory, 'uapkg.json'), '{}');
    vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, profile);
    vi.stubEnv('UAPKG_NO_TELEMETRY', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves the nearest project setting without changing the global value or other projects', () => {
    expect(isTelemetryEnabled(project)).toBe(true);
    writeFileSync(join(project, '.uapkg/config.json'), '{"telemetry":false}');
    expect(isTelemetryEnabled(nested)).toBe(false);
    expect(createConfig({ cwd: nested }).get('telemetry')).toBe(false);
    expect(isTelemetryEnabled(other)).toBe(true);
    writeFileSync(join(nested, '.uapkg/config.json'), '{"telemetry":true}');
    expect(isTelemetryEnabled(nested)).toBe(true);
    expect(isTelemetryEnabled(project)).toBe(false);
    expect(createConfig({ cwd: nested }).get('telemetry', { scope: 'global' })).toBeNull();
  });

  it('honors global and environment opt-outs even when the project explicitly enables telemetry', () => {
    writeFileSync(join(project, '.uapkg/config.json'), '{"telemetry":true}');
    writeFileSync(join(profile, 'config.json'), '{"telemetry":false}');
    const config = createConfig({ cwd: project });
    expect(config.get('telemetry', { scope: 'local' })).toBe(true);
    expect(config.get('telemetry')).toBe(false);
    expect(isTelemetryEnabled(nested)).toBe(false);
    expect(isTelemetryEnabled(other)).toBe(false);
    writeFileSync(join(profile, 'config.json'), '{"telemetry":true}');
    expect(isTelemetryEnabled(nested)).toBe(true);
    vi.stubEnv('UAPKG_NO_TELEMETRY', '1');
    expect(isTelemetryEnabled(nested)).toBe(false);
    expect(isTelemetryEnabled(other)).toBe(false);
  });

  it.each(['{"telemetry":"false"}', '{"telemetry":'])(
    'suppresses reporting for an unreadable project choice (%s) while a sibling uses its own settings',
    (value) => {
      writeFileSync(join(project, '.uapkg/config.json'), value);
      expect(isTelemetryEnabled(nested)).toBe(false);
      expect(isTelemetryEnabled(other)).toBe(true);
    },
  );
});

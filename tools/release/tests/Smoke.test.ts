import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { runDiagnosticSmoke } from '../../DiagnosticSmoke.ts';
import { renderHeadlessCredentialSmoke, renderInkSmoke } from '../Smoke.ts';

describe('headless credential-store qualification', () => {
  function probe(requireUnavailable: boolean, failure = '') {
    const scratch = mkdtempSync(path.join(os.tmpdir(), 'uapkg-headless-probe-'));
    try {
      const file = path.join(scratch, 'probe.mjs');
      writeFileSync(
        file,
        `import assert from 'node:assert/strict';
let roundTrips = 0;
const failure = ${JSON.stringify(failure)};
const api = { CredentialStore: class {
  async assertAvailable() {
    roundTrips += 1;
    const unavailable = 'Secure operating-system credential storage is unavailable. UAPKG will not save login secrets in plaintext.';
    if (failure === 'unavailable') throw new Error(unavailable);
    if (failure === 'string') throw unavailable;
    if (failure === 'native') throw new Error('Native module failed to load');
  }
}};
${renderHeadlessCredentialSmoke()}
assert.equal(roundTrips, 1);
`,
      );
      const result = spawnSync(process.execPath, [file], {
        env: { ...process.env, UAPKG_RELEASE_SMOKE_REQUIRE_UNAVAILABLE: requireUnavailable ? '1' : '' },
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      return result;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  it('accepts verified secure storage or the exact unavailable result on general headless hosts', () => {
    for (const failure of ['', 'unavailable']) {
      const result = probe(false, failure);
      expect(result.status, result.stderr).toBe(0);
    }
  });

  it('requires unavailable storage in explicitly isolated environments', () => {
    const unavailable = probe(true, 'unavailable');
    expect(unavailable.status, unavailable.stderr).toBe(0);
    const available = probe(true);
    expect(available.status).not.toBe(0);
    expect(available.stderr).toContain('must exercise unavailable secure storage');
  });

  it.each([false, true])('rejects unrelated errors and non-Error failures with strict isolation=%s', (strict) => {
    for (const failure of ['native', 'string']) {
      const result = probe(strict, failure);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('must either pass a secure round-trip');
    }
  });
});

describe('packaged diagnostics', () => {
  const expected = { cliPath: '/engine/dist/cli.js', secret: 'uapkg-release-smoke-private-environment-value' };
  const healthy = `UAPKG debug information
  CLI path: ${expected.cliPath}
System:
  Environment collection: available
  OS: Windows
  CPU: processor
  Memory: 32 GB
Tools on PATH:
  Node: v22.0.1
  npm: 11.2.3
  pnpm: 10.6.4
  Git: 2.39.3
`;
  const timeout = healthy.replace('available', 'partial').replace('11.2.3', 'unavailable (timed out)');
  const empty = healthy.replace(/(Node|npm|pnpm|Git): .+/g, '$1: Not Found');
  const request = {
    cliPath: expected.cliPath,
    executable: 'cli',
    args: ['--debug-info'],
    cwd: '.',
    env: {},
    timeout: 25_000,
  };
  const development = { launcherPath: '/private/launcher', version: '1.2.3' };
  const launcher = [
    'Profile: development',
    'Launcher context: available',
    'Launcher path: ' + development.launcherPath,
    'Installation owner: development',
    'Global CLI version: latest',
    'Project CLI pin: 999.0.0',
    'Selected CLI version: ' + development.version,
    'Selection reason: development',
    'Engine kind: development',
    'Offline: yes',
    '',
  ].join('\n');
  type Case = Parameters<typeof runDiagnosticSmoke>[0]['scenario'];
  const output = (stdout: string, stderr = '') => ({ stdout, stderr, status: 0 });
  function trial(
    scenario: Case,
    outputs: { stdout: string; stderr: string; status: number | null; error?: Error }[],
    dev = false,
  ) {
    const events: string[] = [];
    const waits: number[] = [];
    let calls = 0;
    const run = () =>
      runDiagnosticSmoke(
        { ...request, scenario, development: dev ? development : undefined },
        {
          invoke: () => outputs[calls++]!,
          wait: (ms) => waits.push(ms),
          log: (line) => events.push(line),
        },
      );
    return { run, events, waits, calls: () => calls };
  }
  const check = (scenario: Case, stdout: string, stderr = '') =>
    trial(scenario, [output(stdout, stderr), output(stdout, stderr)]).run;

  it('never waits or runs again after a complete report, including legitimate missing tools', () => {
    for (const stdout of [healthy, empty]) {
      const t = trial('host', [output(stdout)]);
      t.run();
      expect(t.calls()).toBe(1);
      expect(t.waits).toEqual([]);
      expect(t.events[0]).toContain('actual=available');
    }
  });

  it('retries one host-only timeout with the same strict expectations and a sanitized record of both attempts', () => {
    for (const first of [timeout, timeout.replace('2.39.3', 'unavailable (timed out)')]) {
      const t = trial('host', [output(first, 'private stderr'), output(healthy)]);
      t.run();
      expect(t.calls()).toBe(2);
      expect(t.waits).toEqual([2000]);
      expect(t.events).toHaveLength(2);
      expect(t.events[0]).toContain('scenario=host attempt=1/2 elapsedMs=');
      expect(t.events[0]).toContain(
        'expected=available actual=partial timedOut=' + (first === timeout ? 'npm ' : 'npm,Git '),
      );
      expect(t.events[1]).toContain('attempt=2/2');
      expect(t.events[1]).toContain('actual=available');
      expect(t.events.join(' ')).not.toMatch(/private stderr|engine|2\.39/);
    }
  });

  it('fails a second timeout without retrying a third time', () => {
    const t = trial('host', [output(timeout), output(timeout), output(healthy)]);
    expect(t.run).toThrow(/attempt=2\/2.*actual=partial timedOut=npm/);
    expect(t.calls()).toBe(2);
    expect(t.waits).toEqual([2000]);
  });

  it('does not retry incomplete, malformed, mixed-failure, secret-bearing or failed commands', () => {
    for (const bad of [
      output(timeout.replace('Git: 2.39.3', '')),
      output(timeout + 'pnpm: 9.9.9\n'),
      output(timeout.replace('2.39.3', 'private-tool-output')),
      output(timeout.replace('2.39.3', 'unavailable')),
      output(timeout.replace('partial', 'unavailable')),
      output(timeout.replace('partial', 'private-state')),
      output(timeout.replace(expected.cliPath, '/private/wrong')),
      output(timeout.replace('CPU: processor', '')),
      output(healthy.replace('available', 'partial')),
      output(timeout.replace('partial', 'available')),
      output(empty.replace('available', 'partial').replaceAll('Not Found', 'unavailable (timed out)')),
      output(timeout + expected.secret),
      output(timeout, expected.secret),
      { ...output(timeout, 'private failure'), status: 1 },
      { ...output(timeout), error: new Error('private process error'), status: null },
    ]) {
      const t = trial('host', [bad, output(healthy)]);
      expect(t.run).toThrow(/scenario=host attempt=1\/2/);
      expect(t.calls()).toBe(1);
      expect(t.waits).toEqual([]);
    }
  });

  it('redacts untrusted text on failures and still checks privacy after a retry', () => {
    for (const bad of [
      output(timeout, expected.secret),
      output(timeout.replace('partial', 'private-state')),
      output(timeout.replace('2.39.3', 'private-tool')),
      { ...output(timeout), status: null, error: new Error('private-message') },
    ]) {
      const t = trial('host', [output(timeout), bad]);
      expect(t.run).toThrow(/^\[diagnostics\](?!.*private-|.*engine|.*smoke-secret).*attempt=2\/2/);
      expect(t.calls()).toBe(2);
    }
  });

  it('never retries collector setup failures or logs arbitrary reasons', () => {
    for (const failure of [
      'Windows job setup failed',
      'Windows FFI unavailable',
      'Collector startup timed out',
      'Windows probe cleanup unconfirmed',
      'private-reason',
    ]) {
      for (const state of ['unavailable', 'partial']) {
        const text = timeout.replace('partial', state) + 'Collection failure: ' + failure + '\n';
        const t = trial('host', [output(text), output(healthy)]);
        expect(t.run).toThrow(failure === 'private-reason' ? /^(?!.*private-reason).*could not collect/ : failure);
        expect(t.calls()).toBe(1);
        expect(t.waits).toEqual([]);
      }
    }
  });

  it('never retries controlled tools, empty PATH or deliberate hangs', () => {
    for (const scenario of ['empty', 'controlled', 'timeout'] as const) {
      const t = trial(scenario, [output(timeout.replace('10.6.4', 'unavailable (timed out)')), output(healthy)]);
      expect(t.run).toThrow('attempt=1/1');
      expect(t.calls()).toBe(1);
      expect(t.waits).toEqual([]);
    }
  });

  it('requires development identity and project selection on every attempt', () => {
    const valid = trial('host', [output(timeout + launcher), output(healthy + launcher)], true);
    valid.run();
    expect(valid.calls()).toBe(2);
    for (const line of launcher.trim().split('\n')) {
      const wrong = launcher.replace(line, line + '-wrong');
      const first = trial('host', [output(timeout + wrong), output(healthy + launcher)], true);
      expect(first.run).toThrow('development field');
      expect(first.calls()).toBe(1);
      const second = trial('host', [output(timeout + launcher), output(healthy + wrong)], true);
      expect(second.run).toThrow('development field');
    }
  });

  it('requires complete host and controlled reports, including the actual fixture versions', () => {
    expect(check('host', healthy)).not.toThrow();
    expect(check('controlled', healthy)).not.toThrow();
    expect(check('controlled', healthy.replace('v22.0.1', 'v18.5.0'))).toThrow('Node');
    expect(check('host', timeout)).toThrow('collect environment');
    expect(check('controlled', timeout)).toThrow('collect environment');
    expect(check('host', healthy.replace('available', 'unavailable'))).toThrow('collect environment');
  });

  it('distinguishes legitimately absent tools from a failed collector', () => {
    expect(check('empty', empty)).not.toThrow();
    expect(check('empty', healthy)).toThrow('Node');
    expect(check('empty', empty.replace('available', 'unavailable'))).toThrow('collect environment');
    expect(check('empty', empty.replace('Git: Not Found', ''))).toThrow('Git');
  });

  it('requires the expected timeout and preserved results from every other probe', () => {
    expect(check('timeout', timeout)).not.toThrow();
    expect(check('timeout', healthy)).toThrow('collect environment');
    expect(check('timeout', timeout.replace('unavailable (timed out)', 'Not Found'))).toThrow('npm');
    expect(check('timeout', timeout.replace('10.6.4', 'unavailable (timed out)'))).toThrow('pnpm');
    expect(check('timeout', timeout.replace('CPU: processor', ''))).toThrow('collect environment');
  });

  it('rejects ambiguous output, wrong executable identity and private values in either stream', () => {
    expect(check('host', healthy + 'Environment collection: unavailable\n')).toThrow('collect environment');
    expect(check('empty', empty.replace(expected.cliPath, '/wrong/cli.js'))).toThrow('executing CLI');
    expect(check('timeout', timeout + expected.secret)).toThrow('private environment');
    expect(check('empty', empty, expected.secret)).toThrow('private environment');
  });
});

describe('packaged interactive runtime probe', () => {
  it.each(['true', 'false'])('observes both Ink frames and raw-mode cleanup with CI=%s', (ci) => {
    const scratch = mkdtempSync(path.join(os.tmpdir(), 'uapkg-ink-probe-'));
    try {
      const probe = path.join(scratch, 'probe.mjs');
      const manifest = path.resolve(import.meta.dirname, '../../../packages/uapkg/package.json');
      writeFileSync(
        probe,
        `import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const require = createRequire(${JSON.stringify(manifest)});
${renderInkSmoke()}`,
      );
      const result = spawnSync(process.execPath, [probe], {
        cwd: scratch,
        env: { ...process.env, CI: ci, CONTINUOUS_INTEGRATION: ci },
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

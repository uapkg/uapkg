import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import { launcherUpdateStream } from '../../src/cli/LauncherUpdatePolicy.ts';
import policyCases from './update-policy-cases.json' with { type: 'json' };

const entry = pathToFileURL(path.resolve(import.meta.dirname, '../../src/cli/LauncherNotices.ts')).href;
function invoke(
  warnings: string,
  tail: string,
  updates = '',
  { args = ['install'], ci = 'false', offline = false }: { args?: string[]; ci?: string; offline?: boolean } = {},
) {
  return spawnSync(
    process.execPath,
    [
      '--conditions=uapkg-source',
      '--input-type=module',
      '-e',
      `import { registerLauncherNoticeFooter } from ${JSON.stringify(entry)};
       registerLauncherNoticeFooter(${JSON.stringify(args)}); ${tail}`,
    ],
    {
      env: {
        ...process.env,
        CI: ci,
        UAPKG_LAUNCHER_NOTICES: warnings,
        UAPKG_LAUNCHER_UPDATE_NOTICES: updates,
        UAPKG_OFFLINE: offline ? '1' : undefined,
      },
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    },
  );
}
const versionNotice = 'A new UAPKG launcher version is available. 0.3.2 -> 0.3.3';
const updateNotice = 'Run `uapkg launcher-update` to update.';
const notice = JSON.stringify({ schemaVersion: 1, messages: [versionNotice, updateNotice, versionNotice] });
const footer = `\nuapkg: ${versionNotice}\nuapkg: ${updateNotice}\n`;
const warning = 'The requested CLI preview has retired.';
const warningPayload = JSON.stringify({ schemaVersion: 1, messages: [warning] });
const warningFooter = `\nuapkg: ${warning}\n`;
describe('launcher notice footer', () => {
  it.each([
    { args: ['list', '--json'] },
    { args: ['run', '--json'] },
    { args: ['run', 'test', '--dry-run', '--json'] },
    { args: ['config', 'get', 'launcher.defaultCliVersion'] },
    { args: ['install', '--frozen'], ci: 'true' },
    { args: ['install'], offline: true },
  ])('preserves the piped command result and warnings for $args', (options) => {
    const result = invoke(
      warningPayload,
      `if ('UAPKG_LAUNCHER_UPDATE_NOTICES' in process.env) throw new Error('context leaked');
       process.stdout.write('{"result":true}'); process.exitCode = 3;`,
      notice,
      options,
    );
    expect(result.status).toBe(3);
    expect(result.stdout).toBe('{"result":true}');
    expect(result.stderr).toBe(warningFooter);
  });
  it('leaves script stdout intact when forwarding --json', () => {
    const result = invoke('', `process.stdout.write('{"passed":12}');`, notice, {
      args: ['--force', 'run', 'test', '--', '--json'],
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('{"passed":12}');
    expect(result.stderr).toBe(footer);
  });
  it('preserves stderr for older launchers and leaves stdout untouched', () => {
    const result = invoke(
      notice,
      `if (process.env.UAPKG_LAUNCHER_NOTICES) throw new Error('context leaked'); process.stdout.write('{"result":true}'); registerLauncherNoticeFooter(); process.exitCode = 7;`,
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(7);
    expect(result.stdout).toBe('{"result":true}');
    expect(result.stderr).toBe(footer);
  });
  it.each(['false', 'true'])('writes ordinary piped update notices once to stdout with CI=%s', (ci) => {
    const result = invoke(
      warningPayload,
      `if ('UAPKG_LAUNCHER_NOTICES' in process.env || 'UAPKG_LAUNCHER_UPDATE_NOTICES' in process.env) throw new Error('context leaked');
       registerLauncherNoticeFooter(); process.stdout.write('result'); console.error('command error'); process.exit(7);`,
      notice,
      { ci },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(7);
    expect(result.stdout).toBe(`result${footer}`);
    expect(result.stderr).toBe(`command error\n${warningFooter}`);
  });
  it.each([1, 2])('a failed write to descriptor %i leaves the other footer and exit status intact', (fd) => {
    const result = invoke(
      warningPayload,
      `import fs from 'node:fs';
       import { syncBuiltinESMExports } from 'node:module';
       const write = fs.writeSync;
       fs.writeSync = (target, ...args) => {
         if (target === ${fd}) throw new Error('stream closed');
         return write(target, ...args);
       };
       syncBuiltinESMExports(); process.exit(3);`,
      notice,
    );
    expect(result.status).toBe(3);
    expect(result.stdout).toBe(fd === 1 ? '' : footer);
    expect(result.stderr).toBe(fd === 2 ? '' : warningFooter);
  });
  it('prints below errors reported during command completion', () => {
    const result = invoke(
      notice,
      `Promise.reject(new Error('command failed')).catch((error) => { console.error(error.message); process.exitCode = 1; });`,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`command failed\n${footer}`);
  });
  it('also handles synchronous parser exits without changing their code', () => {
    const result = invoke(notice, "console.error('invalid arguments'); process.exit(12);");
    expect(result.status).toBe(12);
    expect(result.stderr).toBe(`invalid arguments\n${footer}`);
  });
  it.each([
    'bad JSON',
    JSON.stringify({ schemaVersion: 2, messages: ['wrong schema'] }),
    JSON.stringify({ schemaVersion: 1, messages: ['\x1b[31mcontrol'] }),
    'x'.repeat(16_385),
  ])('ignores malformed or unbounded inherited context', (raw) => {
    const validUpdates = invoke(raw, "process.stdout.write('ok');", notice);
    expect(validUpdates.status).toBe(0);
    expect(validUpdates.stdout).toBe(`ok${footer}`);
    expect(validUpdates.stderr).toBe('');
    const validWarnings = invoke(warningPayload, "process.stdout.write('ok');", raw);
    expect(validWarnings.status).toBe(0);
    expect(validWarnings.stdout).toBe('ok');
    expect(validWarnings.stderr).toBe(warningFooter);
  });
});

describe('launcher update policy', () => {
  it.each(policyCases)('classifies $args', ({ args, exempt }) => {
    expect(launcherUpdateStream(args) === undefined).toBe(exempt);
  });
});

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

const entry = pathToFileURL(path.resolve(import.meta.dirname, '../../src/cli/LauncherNotices.ts')).href;
function invoke(warnings: string, tail: string, updates = '') {
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { registerLauncherNoticeFooter } from ${JSON.stringify(entry)}; registerLauncherNoticeFooter(); ${tail}`,
    ],
    {
      env: { ...process.env, UAPKG_LAUNCHER_NOTICES: warnings, UAPKG_LAUNCHER_UPDATE_NOTICES: updates },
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
  it('consumes both payloads and writes each footer once to its stream', () => {
    const result = invoke(
      warningPayload,
      `if ('UAPKG_LAUNCHER_NOTICES' in process.env || 'UAPKG_LAUNCHER_UPDATE_NOTICES' in process.env) throw new Error('context leaked');
       registerLauncherNoticeFooter(); process.stdout.write('result'); console.error('command error'); process.exit(7);`,
      notice,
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

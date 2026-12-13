import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { runScript } from '../src/index.ts';

const windows = process.platform === 'win32';
const shell = windows ? 'cmd.exe' : '/bin/sh';
const gitSh = join(process.env.ProgramFiles ?? '', 'Git', 'bin', 'sh.exe');
const args = [
  '--flag',
  '001',
  '',
  'two words',
  "it's",
  'quotes"and\'apostrophes',
  'curly’s',
  'space at end\\',
  'a&b|c',
  'x^y',
  '(one)',
  '%UAPKG_RUN_TEST%',
  '!UAPKG_RUN_TEST!',
  '$UAPKG_RUN_TEST',
  '--%',
  '$(echo unexpected)',
  'a & echo bad > unexpected.txt',
  '🚀',
];
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'uapkg script runner-'));
  vi.stubEnv('UAPKG_RUN_TEST', 'inherited');
  writeFileSync(
    join(cwd, 'record.cjs'),
    `
    const result = { args: process.argv.slice(2), env: process.env.UAPKG_RUN_TEST, initCwd: process.env.INIT_CWD };
    require('node:fs').writeFileSync('result.json', JSON.stringify(result));
    process.exitCode = 27;
  `,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

async function checkArguments(executable: string, command: string) {
  expect(await runScript({ shell: executable, cwd, command, args })).toBe(27);
  expect(existsSync(join(cwd, 'unexpected.txt'))).toBe(false);
  expect(JSON.parse(readFileSync(join(cwd, 'result.json'), 'utf8'))).toEqual({
    args,
    env: 'inherited',
    initCwd: process.cwd(),
  });
}

it('passes literal arguments, inherits the environment and returns the child exit code', async () => {
  await checkArguments(shell, 'node record.cjs');
});

it('applies environment overrides only to the child and reserves INIT_CWD for the invocation', async () => {
  vi.stubEnv('INIT_CWD', 'parent');
  const env = { UAPKG_RUN_TEST: 'script', INIT_CWD: 'ignored' };
  expect(await runScript({ shell, cwd, command: 'node record.cjs', env, initCwd: cwd })).toBe(27);
  expect(JSON.parse(readFileSync(join(cwd, 'result.json'), 'utf8'))).toEqual({
    args: [],
    env: 'script',
    initCwd: cwd,
  });
  expect(process.env.UAPKG_RUN_TEST).toBe('inherited');
  expect(process.env.INIT_CWD).toBe('parent');
});

it('keeps script stdout and stderr separate and preserves the exit code', () => {
  writeFileSync(join(cwd, 'streams.cjs'), "console.log('output'); console.error('warning'); process.exitCode = 17;");
  const entry = new URL('../src/index.ts', import.meta.url).href;
  const options = { shell, cwd, command: 'node streams.cjs' };
  const code = `import { runScript } from ${JSON.stringify(entry)};
    process.exitCode = await runScript(${JSON.stringify(options)});`;
  const child = spawnSync(process.execPath, ['--conditions=uapkg-source', '--input-type=module', '-e', code], {
    encoding: 'utf8',
    timeout: 5000,
  });
  expect(child.status, child.stderr).toBe(17);
  expect(child.stdout.trim()).toBe('output');
  expect(child.stderr).not.toContain('output');
  expect(child.stderr).toContain('warning');
});

it.skipIf(spawnSync('pwsh', ['--version']).status !== 0)('supports a PowerShell override', async () => {
  await checkArguments('pwsh', 'node record.cjs');
});

it.skipIf(!windows)('preserves arguments for native executables in Windows PowerShell', async () => {
  await checkArguments('powershell.exe', 'node record.cjs');
});

it.skipIf(!windows)('keeps Windows PowerShell cmdlet arguments as strings', async () => {
  const value = "a & 'b' %UAPKG_RUN_TEST%";
  const command = 'Set-Content -LiteralPath cmdlet.txt -Value';
  expect(await runScript({ shell: 'powershell.exe', cwd, command, args: [value] })).toBe(0);
  expect(readFileSync(join(cwd, 'cmdlet.txt'), 'utf8').trim()).toBe(value);
});

it.skipIf(!windows || !existsSync(gitSh))('preserves apostrophes when using Git sh on Windows', async () => {
  await checkArguments(gitSh, 'node record.cjs');
});

it.skipIf(!windows)('preserves arguments through a Windows batch shim', async () => {
  writeFileSync(join(cwd, 'run-test.cmd'), '@node record.cjs %*\r\n');
  await checkArguments('cmd.exe', 'run-test');
});

it.skipIf(windows)('returns the conventional exit code for a terminated shell', async () => {
  expect(await runScript({ shell, cwd, command: 'kill -TERM $$' })).toBe(143);
});

it('rejects a missing shell and removes signal handlers after failure and success', async () => {
  const listeners = () => [process.listeners('SIGINT'), process.listeners('SIGTERM')];
  const original = listeners();
  await expect(runScript({ shell: join(cwd, 'missing'), cwd, command: 'exit 0' })).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expect(listeners()).toEqual(original);
  expect(await runScript({ shell, cwd, command: 'exit 0' })).toBe(0);
  expect(listeners()).toEqual(original);
});

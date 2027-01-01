import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fixtureVersions, runDiagnosticSmoke } from '../DiagnosticSmoke.ts';

function writeTool(directory: string, tool: string, body: string): void {
  const flag = tool === 'Git' ? '--version' : '-v';
  const windows = process.platform === 'win32';
  const name = tool.toLowerCase() + (windows ? '.cmd' : '');
  const check = windows
    ? `@echo off\r\nif not "%~1"=="${flag}" exit /b 1\r\n`
    : `#!/bin/sh\n[ "$1" = "${flag}" ] || exit 1\n`;
  writeFileSync(path.join(directory, name), check + body + (windows ? '\r\n' : '\n'), { mode: 0o755 });
}

function assertProbeStopped(pid: number): void {
  try {
    // Docker's PID 1 can leave a terminated orphan visible to kill(pid, 0) until reaped.
    if (process.platform === 'linux') {
      if (/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) return;
    } else {
      process.kill(pid, 0);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH' || code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Packaged diagnostics left the timed-out npm probe running.');
}

/** Require real tool results and verify that an isolated timeout preserves the other three. */
export function smokePackagedDiagnostics(
  command: { executable: string; args: string[] },
  cwd: string,
  env: NodeJS.ProcessEnv,
): void {
  const cliPath = command.args[0] ?? command.executable;
  const directory = mkdtempSync(path.join(os.tmpdir(), 'uapkg-smoke-tools-'));
  const run = (scenario: 'empty' | 'controlled' | 'timeout' | 'host') => {
    const environment: NodeJS.ProcessEnv = { ...env };
    if (scenario !== 'host') {
      // Windows may otherwise prefer a differently cased inherited Path.
      for (const key of Object.keys(environment)) if (key.toLowerCase() === 'path') delete environment[key];
      environment.PATH = directory;
    }
    if (scenario === 'timeout') environment.UAPKG_RELEASE_SMOKE_NODE = process.execPath;
    runDiagnosticSmoke({
      scenario,
      cliPath,
      executable: command.executable,
      args: [...command.args, '--debug-info'],
      cwd,
      env: environment,
      timeout: 25_000,
    });
  };
  try {
    run('empty');
    for (const [tool, version] of Object.entries(fixtureVersions))
      writeTool(directory, tool, `echo ${tool === 'Git' ? 'git version ' : ''}${version}`);
    run('controlled');

    // Use the test runner by absolute path, even on hosts with no Node installation on PATH.
    writeFileSync(
      path.join(directory, 'hang.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('npm.pid', import.meta.url), String(process.pid));
console.error(process.env.UAPKG_RELEASE_SMOKE_SECRET);
setTimeout(() => {}, 30_000);
`,
    );
    writeTool(
      directory,
      'npm',
      process.platform === 'win32'
        ? '"%UAPKG_RELEASE_SMOKE_NODE%" "%~dp0hang.mjs"'
        : 'exec "$UAPKG_RELEASE_SMOKE_NODE" "${0%/*}/hang.mjs"',
    );
    run('timeout');
    assertProbeStopped(Number(readFileSync(path.join(directory, 'npm.pid'), 'utf8')));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  run('host');
}

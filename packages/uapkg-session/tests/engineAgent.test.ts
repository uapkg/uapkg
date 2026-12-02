import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { collectEngineAgent } from '../src/engineAgent.ts';

const cwd = join(tmpdir(), 'originating project');
function probe(script: string, signal = new AbortController().signal) {
  return collectEngineAgent(cwd, process.execPath, ['-e', script, '--'], signal);
}

describe('session engine probe', () => {
  it('uses the originating project directory in a private helper', async () => {
    await expect(probe('process.send(process.env.UAPKG_INTERNAL_SESSION_CWD)')).resolves.toBe(cwd);
  });

  it('turns an oversized reply or an exited helper into a read failure', async () => {
    await expect(probe("process.send('x'.repeat(128))")).resolves.toBe('discovery/read-failed');
    await expect(probe('process.exit(1)')).resolves.toBe('discovery/read-failed');
  });

  it('cancels the probe when collection stops', async () => {
    const wait = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000)';
    const controller = new AbortController();
    const result = probe(wait, controller.signal);
    controller.abort();
    await expect(result).resolves.toBe('discovery/time-cutoff');
    await expect(probe('process.send("too-late")', controller.signal)).resolves.toBe('discovery/time-cutoff');
  });

  it('reaps the blocked operating-system process when the deadline expires', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uapkg-probe-test-'));
    const pidFile = join(dir, 'pid');
    try {
      const code = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);`;
      const result = probe(code);
      await expect.poll(() => existsSync(pidFile), { timeout: 1_900 }).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await expect(result).resolves.toBe('discovery/time-cutoff');
      await expect
        .poll(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ESRCH';
          }
        })
        .toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

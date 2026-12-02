import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

const ENGINE_DISCOVERY_BUDGET_MS = 2_000;
export const ENGINE_AGENT_LIMIT = 127;
export const ENGINE_READ_FAILED = 'discovery/read-failed';
const TIME_CUTOFF = 'discovery/time-cutoff';

/** The detached sender owns this deadline. A stuck filesystem read cannot block its timer. */
export function collectEngineAgent(
  cwd: string,
  executable: string,
  engineArgs: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) return Promise.resolve(TIME_CUTOFF);
  const cutoff = Date.now() + ENGINE_DISCOVERY_BUDGET_MS;
  return new Promise<string>((resolve) => {
    const child = spawn(executable, [...engineArgs, '--internal-engine-discovery'], {
      cwd: tmpdir(),
      env: { ...process.env, UAPKG_INTERNAL_SESSION_CWD: cwd, UAPKG_INTERNAL_ENGINE_DEADLINE: String(cutoff) },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    let settled = false;
    const finish = (agent: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve(Date.now() >= cutoff ? TIME_CUTOFF : agent);
    };
    const abort = () => finish(TIME_CUTOFF);
    const timer = setTimeout(abort, Math.max(0, cutoff - Date.now()));
    signal.addEventListener('abort', abort, { once: true });
    child.once('message', (value: unknown) => {
      finish(
        typeof value === 'string' && value.length > 0 && value.length <= ENGINE_AGENT_LIMIT
          ? value
          : ENGINE_READ_FAILED,
      );
    });
    child.once('error', () => finish(ENGINE_READ_FAILED));
    child.once('exit', () => finish(ENGINE_READ_FAILED));
  });
}

import { spawn, type ChildProcess } from 'node:child_process';
import { access, constants, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isSea } from 'node:sea';
import { canUseWindowsProbeFFI } from '#cli/cli/WindowsProbeJob.ts';
import { cleanupReserveMs, runWindowsProbeSupervisor } from '#cli/cli/WindowsProbeSupervisor.ts';

export const tools = ['Node', 'npm', 'pnpm', 'Git'] as const;
type Tool = (typeof tools)[number];
type Results = Partial<Record<Tool, string>>;
export interface EnvironmentCollection {
  status: 'available' | 'partial' | 'unavailable';
  failure?:
    | 'Windows FFI unavailable'
    | 'Windows job setup failed'
    | 'Collector startup timed out'
    | 'Windows probe cleanup unconfirmed';
  tools: Results;
}

const windows = process.platform === 'win32';
const systemDirectory = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const outputLimit = (128 * 1024) / tools.length;
const version = /^v?\d+(?:\.\d+){1,3}(?:\.windows\.\d+|[-+][0-9A-Za-z.-]+)?$/;

/** Only the version is reportable, never the command line, tool path, stderr or arbitrary stdout. */
export function parseToolVersion(tool: Tool, stdout: string): string | undefined {
  const value = stdout.trim();
  if (value.length > 120) return undefined;
  const candidate = tool === 'Git' ? /^git version (\S+)(?: \(Apple Git-[\d.]+\))?$/.exec(value)?.[1] : value;
  return candidate && version.test(candidate) ? candidate : undefined;
}

/** Resolve only on PATH. In particular cmd.exe must not pick up a script in the temporary directory. */
async function findTool(tool: Tool): Promise<string | undefined> {
  const extensions = windows
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => /^\.(com|exe|bat|cmd)$/i.test(ext))
    : [''];
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!path.isAbsolute(dir) || dir.includes('"')) continue;
    for (const ext of extensions) {
      const file = path.join(dir, tool.toLowerCase() + ext);
      try {
        if (!(await stat(file)).isFile()) continue;
        if (!windows) await access(file, constants.X_OK);
        return file;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
  }
}

/** Child output stays inside the collector. The parent owns the deadline and the entire process tree. */
async function probe(tool: Tool): Promise<string> {
  const file = await findTool(tool);
  if (!file) return 'Not Found';
  const flag = tool === 'Git' ? '--version' : '-v';
  const batch = windows && /\.(cmd|bat)$/i.test(file);
  // Expand the quoted script path exactly once, including paths containing spaces or percent signs.
  const command = batch ? path.join(systemDirectory, 'cmd.exe') : file;
  const args = batch ? ['/d', '/v:off', '/s', '/c', '""%UAPKG_INTERNAL_PROBE%" ' + flag + '"'] : [flag];
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: batch ? { ...process.env, UAPKG_INTERNAL_PROBE: file } : process.env,
      windowsVerbatimArguments: batch,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    let bytes = 0;
    child.stdout.on('data', (data: Buffer) => {
      bytes += data.length;
      if (bytes > outputLimit) {
        child.stdout.pause();
        resolve('oversized');
      } else output += data.toString('utf8');
    });
    child.on('error', () => resolve('unavailable'));
    child.stdout.on('error', () => resolve('unavailable'));
    child.on('close', (code) => resolve((code === 0 && parseToolVersion(tool, output)) || 'unavailable'));
  });
}

function internalCommand(flag: string) {
  return { executable: process.execPath, args: [...(isSea() ? [] : [path.resolve(process.argv[1]!)]), flag] };
}

export async function runEnvironmentCollector(worker = internalCommand('--internal-debug-worker')): Promise<void> {
  if (!process.send || !process.connected) return;
  if (windows && process.env.PATH) return runWindowsProbeSupervisor(worker);
  return runToolWorker();
}

/** Private IPC channel. A slow tool cannot delay publication of another tool's version. */
export async function runToolWorker(): Promise<void> {
  if (!process.send || !process.connected) return;
  const cancel = () => process.exit(1);
  process.once('disconnect', cancel);
  try {
    const start = new Promise<unknown>((resolve) => process.once('message', resolve));
    process.send('ready');
    if ((await start) !== 'start') return;
    await Promise.all(
      tools.map(async (tool) => {
        const value = await probe(tool).catch(() => 'unavailable');
        process.send?.({ tool, value });
      }),
    );
  } finally {
    process.off('disconnect', cancel);
  }
}

function stopCollector(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (!windows) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  }
  child.kill('SIGKILL');
}

export function collectDebugEnvironment(
  command = internalCommand('--internal-debug-collector'),
  timeout = 20_000,
  // Windows package-manager batch wrappers can launch Node twice in succession.
  probeTimeout = windows ? 16_000 : 5_000,
): Promise<EnvironmentCollection> {
  if (windows && process.env.PATH && !canUseWindowsProbeFFI()) {
    return Promise.resolve({ status: 'unavailable', failure: 'Windows FFI unavailable', tools: {} });
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (['envinfo_debug', 'node_options', 'node_path'].includes(key.toLowerCase())) delete env[key];
  }
  Object.assign(env, {
    COREPACK_ENABLE_NETWORK: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_PROJECT_SPEC: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  });
  return new Promise((resolve) => {
    const deadline = performance.now() + timeout;
    const child = spawn(command.executable, command.args, {
      cwd: os.tmpdir(),
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: !windows,
      windowsHide: true,
    });
    const results: Results = {};
    let settled = false;
    let oversized = false;
    let supervised = false;
    let drained = false;
    let stopping: 'failed' | 'timeout' | undefined;
    let probeTimer: NodeJS.Timeout | undefined;
    const finish = (reason: 'done' | 'failed' | 'timeout', failure?: EnvironmentCollection['failure']) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(probeTimer);
      if (reason !== 'done' || oversized) stopCollector(child);
      if (child.connected) child.disconnect();
      child.unref();
      if (reason === 'timeout' && !probeTimer) failure = 'Collector startup timed out';
      if (supervised && !drained) failure = 'Windows probe cleanup unconfirmed';
      const received = Object.keys(results).length;
      const complete =
        !failure && reason === 'done' && tools.every((tool) => results[tool] && results[tool] !== 'unavailable');
      if (reason === 'timeout' && probeTimer) {
        for (const tool of tools) results[tool] ??= 'unavailable (timed out)';
      }
      resolve({
        status: complete ? 'available' : received ? 'partial' : 'unavailable',
        tools: results,
        ...(failure && { failure }),
      });
    };
    // Stop accepting results at the probe deadline. Keep the supervisor alive
    // until its job is empty or the independent outer watchdog expires.
    const stop = (reason: 'failed' | 'timeout') => {
      if (settled || stopping) return;
      if (!supervised || !child.connected) return finish(reason);
      stopping = reason;
      child.send('stop', (error) => {
        if (error) finish(reason);
      });
    };
    const timer = setTimeout(() => finish(stopping ?? 'timeout'), Math.max(0, deadline - performance.now()));
    child.on('message', (message) => {
      if (settled) return;
      if (supervised && message === 'drained') drained = true;
      if (stopping) return;
      if (!probeTimer && (message === 'ffi-unavailable' || message === 'job-failed')) {
        finish('failed', message === 'ffi-unavailable' ? 'Windows FFI unavailable' : 'Windows job setup failed');
        return;
      }
      if ((message === 'ready' || message === 'supervised') && !probeTimer) {
        supervised = message === 'supervised';
        const budget = supervised
          ? Math.min(probeTimeout, deadline - performance.now() - cleanupReserveMs)
          : probeTimeout;
        if (budget <= 0) return stop('timeout');
        probeTimer = setTimeout(() => stop('timeout'), budget);
        child.send('start', (error) => {
          if (error) stop('failed');
        });
        return;
      }
      if (!probeTimer || !message || typeof message !== 'object') return;
      const { tool, value } = message as { tool: Tool; value: string };
      if (!tools.includes(tool) || results[tool] || typeof value !== 'string') return;
      if (value === 'oversized') oversized = true;
      results[tool] = value === 'Not Found' || (value.length <= 120 && version.test(value)) ? value : 'unavailable';
      if (Object.keys(results).length === tools.length) {
        clearTimeout(probeTimer);
        if (oversized) stop('failed');
      }
    });
    child.once('error', () => stop('failed'));
    child.once('close', (code) => finish(stopping ?? (code === 0 ? 'done' : 'failed')));
  });
}

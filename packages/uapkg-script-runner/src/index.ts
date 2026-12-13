import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import { basename, resolve } from 'node:path';
import { powerShellArguments } from '#script-runner/powershell.ts';
import { cmdArguments } from '#script-runner/windows.ts';

export interface RunScriptOptions {
  readonly command: string;
  readonly cwd: string;
  /** Directory where the command was invoked. Defaults to the caller's working directory. */
  readonly initCwd?: string;
  /** Child-only overrides for inherited variables. The runner always sets INIT_CWD. */
  readonly env?: Readonly<Record<string, string>>;
  readonly shell: string;
  readonly args?: readonly string[];
}

function posixArgument(value: string): string {
  // Keeping the arguments in the quoted program also prevents MSYS from reparsing individual argv entries.
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function invocation({ shell, command, cwd, args = [] }: RunScriptOptions) {
  const executable = basename(shell)
    .toLowerCase()
    .replace(/\.exe$/, '');
  switch (executable) {
    case 'cmd':
      return { args: cmdArguments(command, cwd, args), windowsVerbatimArguments: true };
    case 'powershell':
    case 'pwsh':
      return { args: powerShellArguments(command, args, executable === 'powershell') };
    default:
      return { args: ['-c', [command, ...args.map(posixArgument)].join(' ')] };
  }
}

/** Run one manifest command in the foreground, inheriting the caller's environment and terminal. */
export async function runScript(options: RunScriptOptions): Promise<number> {
  const { args, windowsVerbatimArguments } = invocation(options);
  const child = spawn(options.shell, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env, INIT_CWD: resolve(options.initCwd ?? process.cwd()) },
    stdio: 'inherit',
    windowsVerbatimArguments,
  });
  let interrupted: NodeJS.Signals | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    interrupted = signal;
    // The attached Windows console delivers Ctrl+C to both processes. kill() would force termination.
    if (process.platform !== 'win32' || signal !== 'SIGINT') child.kill(signal);
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const [code, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null];
    const termination = interrupted ?? signal;
    return termination ? 128 + constants.signals[termination] : (code ?? 1);
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

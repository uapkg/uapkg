import { statSync } from 'node:fs';
import { resolve } from 'node:path';

const batchExtension = /\.(?:bat|cmd)$/i;

/** A batch shim that forwards %* introduces a second round of cmd.exe parsing. */
function isBatchCommand(command: string, cwd: string): boolean {
  const match = /^\s*(?:"([^"]+)"|([^\s&|<>]+))/.exec(command);
  const executable = match?.[1] ?? match?.[2];
  if (!executable) return false;
  if (batchExtension.test(executable)) return true;
  if (/\.(?:exe|com)$/i.test(executable)) return false;

  const directories = /[\\/]/.test(executable) ? [cwd] : [cwd, ...(process.env.PATH ?? '').split(';')];
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';');
  for (const directory of directories) {
    const base = resolve(cwd, directory.replace(/^"|"$/g, ''), executable);
    for (const extension of extensions) {
      if (statSync(base + extension, { throwIfNoEntry: false })?.isFile()) return batchExtension.test(extension);
    }
  }
  return false;
}

function escapeMeta(value: string): string {
  return value.replace(/[\t !%^&()<>|"]/g, '^$&');
}

export function windowsArgument(value: string): string {
  // Windows argv parsing consumes backslashes before a literal quote or the closing quote.
  return !value || /[\s"]/.test(value)
    ? '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"'
    : value;
}

function quoteArgument(value: string, batch: boolean): string {
  if (/[\r\n]/.test(value)) throw new Error('cmd.exe cannot forward arguments containing line breaks.');
  const escaped = escapeMeta(windowsArgument(value));
  return batch ? escapeMeta(escaped) : escaped;
}

export function cmdArguments(command: string, cwd: string, args: readonly string[]): string[] {
  const batch = args.length > 0 && isBatchCommand(command, cwd);
  const script = [command, ...args.map((arg) => quoteArgument(arg, batch))].join(' ');
  return ['/d', '/v:off', '/s', '/c', '"' + script + '"'];
}

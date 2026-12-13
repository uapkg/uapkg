import { windowsArgument } from '#script-runner/windows.ts';

function literal(value: string): string {
  // PowerShell also treats typographic apostrophes as quoting characters.
  return "'" + value.replace(/['\u2018-\u201b]/gu, '$&$&') + "'";
}

function program(command: string, args: readonly string[], legacy: boolean): string {
  if (!args.length) return command;
  const target = legacy && /^\s*([\w.:\\/-]+)(?:\s+[^;|&\r\n]*)?$/.exec(command)?.[1];
  if (target) {
    // Windows PowerShell 5 drops empty arguments and re-parses quotes for native executables.
    // Its stop-parsing marker accepts a Windows command line but still expands %variables%.
    const raw = args.map(windowsArgument).join(' ');
    return [
      `if ($ExecutionContext.InvokeCommand.GetCommand(${literal(target)}, 'All').CommandType -eq 'Application') {`,
      ...(raw.includes('%') ? ["  $env:UAPKG_INTERNAL_PERCENT = '%'"] : []),
      `  $uapkgArgs = @('--%', ${literal(raw.replaceAll('%', '%UAPKG_INTERNAL_PERCENT%'))})`,
      '} else {',
      `  $uapkgArgs = @(${args.map(literal).join(', ')})`,
      '}',
      `${command} @uapkgArgs`,
    ].join('\n');
  }
  // Even a quoted --% would stop PowerShell parsing the rest of the command.
  return [command, ...args.map((arg) => (arg === '--%' ? "@('--%')" : literal(arg)))].join(' ');
}

export function powerShellArguments(command: string, args: readonly string[], legacy: boolean): string[] {
  // -Command normally converts a failing native program's exit status to 1.
  const status = '\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }';
  return ['-NoLogo', '-NoProfile', '-Command', program(command, args, legacy) + status];
}

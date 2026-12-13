import policy from '#cli/update-policy.json' with { type: 'json' };

function isPositional(arg: string): boolean {
  return !arg.startsWith('-') || arg === '-' || /^-(?:\d+(?:\.\d+)?|\.\d+)$/.test(arg);
}

/** Classify launcher information only. The CLI's own parser handles the requested command. */
export function launcherUpdateStream(args: readonly string[]): 'stdout' | 'stderr' | undefined {
  const words: string[] = [];
  const enabled = new Set<string>();
  const delimiter = args.indexOf('--');
  const end = delimiter < 0 ? args.length : delimiter;

  for (let index = 0; index < end; index++) {
    const arg = args[index]!;
    if (isPositional(arg)) {
      words.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    let name = equals < 0 ? arg : arg.slice(0, equals);
    if (name.startsWith('--')) name = name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
    if (policy.valueOptions.includes(name)) {
      if (equals < 0 && index + 1 < end && isPositional(args[index + 1]!)) index++;
      continue;
    }
    if (name.startsWith('--no-')) {
      if (equals < 0) enabled.delete('--' + name.slice(5));
      continue;
    }
    let value = true;
    if (equals >= 0) value = arg.slice(equals + 1) === 'true';
    else if (args[index + 1] === 'true' || args[index + 1] === 'false') value = args[++index] === 'true';
    if (value) enabled.add(name);
    else enabled.delete(name);
  }

  const startsWith = (command: readonly string[]) => command.every((word, index) => words[index] === word);
  if (
    policy.flags.some((flag) => enabled.has(flag)) ||
    policy.commands.some(startsWith) ||
    policy.exactCommands.some((command) => words.length === command.length && startsWith(command)) ||
    policy.commandFlags.some((rule) => startsWith(rule.command) && rule.flags.some((flag) => enabled.has(flag)))
  )
    return undefined;

  // The script owns stdout, including when its output is piped to another tool.
  return words[0] === 'run' ? 'stderr' : 'stdout';
}

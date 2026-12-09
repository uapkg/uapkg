import type { Argv } from 'yargs';

export function withPatchPolicyOptions<T extends Argv>(parser: T) {
  return parser
    .option('ignore-patch-failures', {
      type: 'boolean',
      default: false,
      describe: 'Continue with the unpatched package if its patch fails to apply during this run',
    })
    .option('allow-unused-patches', {
      type: 'boolean',
      default: false,
      describe: 'Allow patches that match no resolved package during this run',
    });
}

export function withScopeOptions<T extends Argv>(parser: T) {
  return parser
    .option('global', {
      type: 'boolean',
      default: false,
      describe: 'Use global configuration scope',
    })
    .option('local', {
      type: 'boolean',
      default: false,
      describe: 'Use local configuration scope',
    });
}

export function resolveScope(global: boolean, local: boolean) {
  if (global && local) {
    throw new Error('[uapkg] --global and --local cannot be used together');
  }

  if (global) {
    return 'global' as const;
  }

  if (local) {
    return 'local' as const;
  }

  return undefined;
}

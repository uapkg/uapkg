import type { Argv } from 'yargs';

export function withInstallOptions<T extends Argv>(parser: T) {
  return parser
    .option('dry-run', {
      type: 'boolean',
      default: false,
      describe: 'Preview changes without writing project files. Registry and Git caches may refresh',
    })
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

export function withWorkspaceOption<T>(parser: Argv<T>) {
  return parser.option('workspace', {
    type: 'string',
    requiresArg: true,
    describe: 'Select a workspace member by package name',
    coerce: (value: unknown) => {
      if (typeof value !== 'string' || !value.trim()) throw new Error('--workspace requires one package name');
      return value;
    },
  });
}

export function withWorkspaceOptions<T>(parser: Argv<T>) {
  return withWorkspaceOption(parser)
    .option('workspaces', { type: 'boolean', describe: 'Select all workspace members except the root project' })
    .conflicts('workspace', 'workspaces');
}

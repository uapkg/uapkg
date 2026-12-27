import type { DiagnosticBase } from '#diagnostics/base/Diagnostic.ts';

// ---------------------------------------------------------------------------
// Manifest diagnostic codes
// ---------------------------------------------------------------------------

/** Manifest content failed schema validation. */
export type ManifestInvalidDiagnostic = DiagnosticBase<
  'MANIFEST_INVALID',
  {
    readonly filePath: string;
    readonly issues: readonly string[];
  }
>;

/** Lockfile content failed schema validation. */
export type LockfileInvalidDiagnostic = DiagnosticBase<
  'LOCKFILE_INVALID',
  {
    readonly filePath: string;
    readonly issues: readonly string[];
  }
>;

/** Lockfile is missing from disk. */
export type LockfileMissingDiagnostic = DiagnosticBase<
  'LOCKFILE_MISSING',
  {
    readonly filePath: string;
  }
>;

export type LockfileSource =
  | { kind: 'local'; path: string; version: string }
  | { kind: 'registry'; registry: string; version?: string; ranges?: string[] }
  | {
      kind: 'git';
      url: string;
      branch?: string;
      commit?: string;
      subdirectory?: string;
      version?: string;
      selectors?: readonly string[];
      registryContext?: string;
    };

export interface LockfileIssue {
  readonly severity: 'error' | 'warning' | 'info';
  readonly code: string;
  readonly message: string;
  readonly packageName?: string;
  readonly locked?: LockfileSource;
  readonly requested?: LockfileSource;
}

/** Lockfile is present but does not match manifest/config expectations. */
export type LockfileOutOfSyncDiagnostic = DiagnosticBase<
  'LOCKFILE_OUT_OF_SYNC',
  {
    readonly issues: readonly LockfileIssue[];
    readonly totalIssues: number;
    readonly additionalIssues: number;
    readonly logFilePath?: string;
  }
>;

/** Overrides are only allowed in root project manifests. */
export type ForbiddenOverridesDiagnostic = DiagnosticBase<
  'FORBIDDEN_OVERRIDES',
  {
    readonly manifestKind: string;
    readonly filePath: string;
  }
>;

/** A registry name referenced in a dependency is not in configuration. */
export type UnresolvedRegistryDiagnostic = DiagnosticBase<
  'UNRESOLVED_REGISTRY',
  {
    readonly registryName: string;
    readonly dependencyName: string;
  }
>;

/** Failed to read a manifest or lockfile from disk. */
export type ManifestReadErrorDiagnostic = DiagnosticBase<
  'MANIFEST_READ_ERROR',
  {
    readonly filePath: string;
    readonly reason: string;
  }
>;

/** Failed to write a manifest or lockfile to disk. */
export type ManifestWriteErrorDiagnostic = DiagnosticBase<
  'MANIFEST_WRITE_ERROR',
  Partial<import('#diagnostics/installer/TransactionFailure.ts').TransactionOperation> & {
    readonly filePath: string;
    readonly reason: string;
    readonly fsCode?: string;
  }
>;

/** The requested package is missing from the manifest's dependency declarations. */
export type DependencyNotFoundDiagnostic = DiagnosticBase<
  'DEPENDENCY_NOT_FOUND',
  {
    readonly packageName: string;
  }
>;

/** Union of all manifest diagnostics. */
export type ManifestDiagnostic =
  | DiagnosticBase<'WORKSPACE_MANAGED_DIRECTORY', { pattern: string }>
  | DiagnosticBase<'WORKSPACE_ROOT_SOURCE', { pattern: string }>
  | DiagnosticBase<'WORKSPACE_MANIFEST_MISSING', { pattern: string }>
  | DiagnosticBase<'WORKSPACE_INVALID', { root: string }>
  | ManifestInvalidDiagnostic
  | LockfileInvalidDiagnostic
  | LockfileMissingDiagnostic
  | LockfileOutOfSyncDiagnostic
  | ForbiddenOverridesDiagnostic
  | UnresolvedRegistryDiagnostic
  | ManifestReadErrorDiagnostic
  | ManifestWriteErrorDiagnostic
  | DependencyNotFoundDiagnostic;

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

export function createManifestInvalidDiagnostic(
  filePath: string,
  issues: readonly string[],
): ManifestInvalidDiagnostic {
  return {
    level: 'error',
    code: 'MANIFEST_INVALID',
    message: `Manifest validation failed for "${filePath}".`,
    hint: 'Review your uapkg.json against the expected schema.',
    data: { filePath, issues },
  };
}

export function createLockfileInvalidDiagnostic(
  filePath: string,
  issues: readonly string[],
): LockfileInvalidDiagnostic {
  return {
    level: 'error',
    code: 'LOCKFILE_INVALID',
    message: `Lockfile validation failed for "${filePath}".`,
    data: { filePath, issues },
  };
}

export function createLockfileMissingDiagnostic(
  filePath: string,
  level: 'warning' | 'error' = 'warning',
): LockfileMissingDiagnostic {
  return {
    level,
    code: 'LOCKFILE_MISSING',
    message: `No lockfile found at "${filePath}".`,
    hint: 'Run `uapkg install` to generate a lockfile, or use `--frozen` only when one already exists.',
    data: { filePath },
  };
}

export function createLockfileOutOfSyncDiagnostic(
  issues: readonly LockfileIssue[],
  totalIssues: number,
  logFilePath?: string,
): LockfileOutOfSyncDiagnostic {
  const summary = 'uapkg.lock is out of sync with the current project dependencies.';
  return {
    level: 'error',
    code: 'LOCKFILE_OUT_OF_SYNC',
    message: logFilePath
      ? `${summary} View the full error list at: ${logFilePath}`
      : [
          summary,
          'The full report could not be saved.',
          ...issues.map((issue) => `[${issue.code}] ${issue.message}`),
        ].join('\n'),
    hint: 'Run `uapkg install` to update uapkg.lock before using `--frozen`.',
    data: {
      issues,
      totalIssues,
      additionalIssues: Math.max(0, totalIssues - issues.length),
      ...(logFilePath && { logFilePath }),
    },
  };
}

export function createForbiddenOverridesDiagnostic(
  manifestKind: string,
  filePath: string,
): ForbiddenOverridesDiagnostic {
  return {
    level: 'error',
    code: 'FORBIDDEN_OVERRIDES',
    message: `Overrides are not allowed in "${manifestKind}" manifests ("${filePath}").`,
    hint: 'Overrides may only appear in root project manifests.',
    data: { manifestKind, filePath },
  };
}

export function createUnresolvedRegistryDiagnostic(
  registryName: string,
  dependencyName: string,
): UnresolvedRegistryDiagnostic {
  return {
    level: 'error',
    code: 'UNRESOLVED_REGISTRY',
    message: `Registry "${registryName}" referenced by dependency "${dependencyName}" is not configured.`,
    hint: 'Add the registry to your uapkg configuration.',
    data: { registryName, dependencyName },
  };
}

export function createManifestReadErrorDiagnostic(filePath: string, reason: string): ManifestReadErrorDiagnostic {
  return {
    level: 'error',
    code: 'MANIFEST_READ_ERROR',
    message: `Failed to read "${filePath}": ${reason}.`,
    hint: 'Ensure the file exists and is valid JSON.',
    data: { filePath, reason },
  };
}

export function createManifestWriteErrorDiagnostic(filePath: string, reason: string): ManifestWriteErrorDiagnostic {
  return {
    level: 'error',
    code: 'MANIFEST_WRITE_ERROR',
    message: `Failed to write "${filePath}": ${reason}${/[.!?]$/.test(reason) ? '' : '.'}`,
    hint: 'Ensure the directory exists and you have write permissions.',
    data: { filePath, reason },
  };
}

export function createDependencyNotFoundDiagnostic(
  packageName: string,
  level: 'info' | 'error' = 'info',
): DependencyNotFoundDiagnostic {
  return {
    level,
    code: 'DEPENDENCY_NOT_FOUND',
    message: `Package "${packageName}" is not declared as a dependency in uapkg.json.`,
    hint: 'Run `uapkg list` to inspect currently declared dependencies.',
    data: { packageName },
  };
}

import type { DiagnosticBase } from '#diagnostics/base/Diagnostic.ts';

// ---------------------------------------------------------------------------
// Installer diagnostic codes
// ---------------------------------------------------------------------------

export type DownloadStage = 'prepare' | 'policy' | 'request' | 'response' | 'write';

/** HTTP download of a package .tgz asset failed. */
export type DownloadFailedDiagnostic = DiagnosticBase<
  'DOWNLOAD_FAILED',
  {
    readonly packageName: string;
    readonly url: string;
    readonly reason: string;
    readonly attempt: number;
    readonly stage: DownloadStage;
    readonly errorCode?: string;
    readonly retryable: boolean;
  }
>;

/** Remote responded with a non-2xx HTTP status. */
export type DownloadHttpStatusDiagnostic = DiagnosticBase<
  'DOWNLOAD_HTTP_STATUS',
  {
    readonly packageName: string;
    readonly url: string;
    readonly status: number;
    readonly stage: 'response';
    readonly attempt: number;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    readonly retryAfterExceeded?: boolean;
  }
>;

/** Download timed out per `network.timeout`. */
export type NetworkTimeoutDiagnostic = DiagnosticBase<
  'NETWORK_TIMEOUT',
  {
    readonly packageName: string;
    readonly url: string;
    readonly timeoutSeconds: number;
    readonly stage: 'request' | 'response';
    readonly errorCode: 'ETIMEDOUT';
    readonly attempt: number;
    readonly retryable: true;
  }
>;

/** Retries exhausted per `network.retries`. */
export type NetworkRetriesExhaustedDiagnostic = DiagnosticBase<
  'NETWORK_RETRIES_EXHAUSTED',
  {
    readonly packageName: string;
    readonly url: string;
    readonly attempts: number;
  }
>;

/** Downloaded file hash did not match the expected integrity from the registry. */
export type IntegrityMismatchDiagnostic = DiagnosticBase<
  'INTEGRITY_MISMATCH',
  {
    readonly packageName: string;
    readonly expected: string;
    readonly actual: string;
  }
>;

/** Failed to extract a .tgz archive into the install path. */
export type ExtractionFailedDiagnostic = DiagnosticBase<
  'EXTRACTION_FAILED',
  {
    readonly packageName: string;
    readonly path: string;
    readonly reason: string;
  }
>;

/** Failed to remove a package directory. */
export type DiskRemoveFailedDiagnostic = DiagnosticBase<
  'DISK_REMOVE_FAILED',
  {
    readonly packageName: string;
    readonly path: string;
    readonly reason: string;
  }
>;

interface ArchiveCacheFailure {
  readonly packageName: string;
  readonly version: string;
  readonly path: string;
  readonly reason: string;
}

export type InstallerDiagnostic =
  | import('#diagnostics/installer/TransactionFailure.ts').TransactionDiagnostic
  | DiagnosticBase<'WORKSPACE_RECOVERY_FAILED', { workspace: string; journalPath?: string }>
  | DiagnosticBase<'ARCHIVE_CACHE_CONFLICT', ArchiveCacheFailure>
  | DiagnosticBase<'ARCHIVE_CACHE_PUBLISH_FAILED', ArchiveCacheFailure>
  | DiagnosticBase<'ARCHIVE_CACHE_REPAIR_FAILED', ArchiveCacheFailure>
  | DiagnosticBase<'PLUGIN_MOUNT_RECOVERY_CONFLICT', { packageName: string; path: string; entry: 'mounted' | 'backup' }>
  | DiagnosticBase<'PLUGIN_LINK_DISCOVERY_FAILED', { packageName: string }>
  | DiagnosticBase<
      'PLUGIN_LINK_DUPLICATE_VISIBLE',
      { packageName: string; descriptor: string; installPath: string; checkout: string; conflicts: string[] }
    >
  | DiagnosticBase<'VENDOR_SOURCE_INVALID', { packageName: string; reason: 'external' | 'mount' | 'link' | 'missing' }>
  | DownloadFailedDiagnostic
  | DownloadHttpStatusDiagnostic
  | NetworkTimeoutDiagnostic
  | NetworkRetriesExhaustedDiagnostic
  | IntegrityMismatchDiagnostic
  | ExtractionFailedDiagnostic
  | DiskRemoveFailedDiagnostic;

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

export function createDownloadFailedDiagnostic(data: DownloadFailedDiagnostic['data']): DownloadFailedDiagnostic {
  const { packageName, stage, attempt, reason, errorCode } = data;
  const local = stage === 'write' || stage === 'prepare';
  return {
    level: 'error',
    code: 'DOWNLOAD_FAILED',
    message: `Download of "${packageName}" failed during ${stage} (attempt ${attempt}). ${reason}${errorCode ? ' (' + errorCode + ')' : ''}.`,
    hint: local
      ? 'Check free space and write access to the temporary directory.'
      : stage === 'policy'
        ? 'Check the artifact URL and its redirects.'
        : 'Check the artifact server and your network connection.',
    data,
  };
}

export function createDownloadHttpStatusDiagnostic(
  data: DownloadHttpStatusDiagnostic['data'],
): DownloadHttpStatusDiagnostic {
  const { packageName, status, attempt } = data;
  return {
    level: 'error',
    code: 'DOWNLOAD_HTTP_STATUS',
    message: `Download of "${packageName}" returned HTTP ${status} (response, attempt ${attempt}).`,
    ...(data.retryAfterExceeded && {
      hint: 'The server requested a longer wait than the automatic retry limit. Try again later.',
    }),
    data,
  };
}

export function createNetworkTimeoutDiagnostic(data: NetworkTimeoutDiagnostic['data']): NetworkTimeoutDiagnostic {
  const { packageName, stage, attempt, timeoutSeconds, errorCode } = data;
  return {
    level: 'error',
    code: 'NETWORK_TIMEOUT',
    message: `Download of "${packageName}" timed out after ${timeoutSeconds}s during ${stage} (attempt ${attempt}, ${errorCode}).`,
    hint: 'Check the artifact server or increase `network.timeout` in your uapkg config.',
    data,
  };
}

export function createNetworkRetriesExhaustedDiagnostic(
  packageName: string,
  url: string,
  attempts: number,
): NetworkRetriesExhaustedDiagnostic {
  return {
    level: 'error',
    code: 'NETWORK_RETRIES_EXHAUSTED',
    message: `Giving up on "${packageName}" after ${attempts} attempts.`,
    hint: 'Increase `network.retries` or check network stability.',
    data: { packageName, url, attempts },
  };
}

export function createIntegrityMismatchDiagnostic(
  packageName: string,
  expected: string,
  actual: string,
): IntegrityMismatchDiagnostic {
  return {
    level: 'error',
    code: 'INTEGRITY_MISMATCH',
    message: `Integrity mismatch for "${packageName}".`,
    hint: 'The download may be corrupt or the registry entry has changed; re-run or report to the registry.',
    data: { packageName, expected, actual },
  };
}

export function createExtractionFailedDiagnostic(
  packageName: string,
  path: string,
  reason: string,
): ExtractionFailedDiagnostic {
  return {
    level: 'error',
    code: 'EXTRACTION_FAILED',
    message: `Extraction of "${packageName}" to "${path}" failed: ${reason}.`,
    data: { packageName, path, reason },
  };
}

export function createDiskRemoveFailedDiagnostic(
  packageName: string,
  path: string,
  reason: string,
): DiskRemoveFailedDiagnostic {
  return {
    level: 'error',
    code: 'DISK_REMOVE_FAILED',
    message: `Failed to remove "${packageName}" at "${path}": ${reason}.`,
    data: { packageName, path, reason },
  };
}

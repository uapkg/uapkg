import { parseRetryAfter } from '@uapkg/common';
import type { DownloadStage } from '@uapkg/diagnostics';

const MAX_DELAY_MS = 30_000;
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** The server delay is a minimum. Stop if we can't honour it within the bound. */
export function responseRetry(status: number, headers: Headers) {
  if (!TRANSIENT_STATUS.has(status)) return { retryable: false };
  const header = headers.get('retry-after')?.trim();
  const retryAfterMs = parseRetryAfter(header);
  if (retryAfterMs === undefined) {
    // A decimal too large to represent is still a request to wait.
    return header && /^\d+$/.test(header) ? { retryable: false, retryAfterExceeded: true } : { retryable: true };
  }
  if (retryAfterMs > MAX_DELAY_MS) return { retryable: false, retryAfterMs, retryAfterExceeded: true };
  return { retryable: true, retryAfterMs };
}

export function downloadRetryDelay(attempt: number, retryAfterMs = 0): number {
  const base = attempt === 1 ? 100 : Math.min(MAX_DELAY_MS / 2, 250 * 2 ** Math.min(attempt - 2, 6));
  return Math.max(retryAfterMs, base + Math.floor(Math.random() * (base + 1)));
}

// Only these literal codes and descriptions may reach diagnostics. In particular,
// fetch causes can include signed URLs, response headers and local filenames.
const transientErrors = new Map([
  ['ECONNREFUSED', 'Connection refused'],
  ['ECONNRESET', 'Connection reset'],
  ['ECONNABORTED', 'Connection aborted'],
  ['ETIMEDOUT', 'Connection timed out'],
  ['EPIPE', 'Connection closed'],
  ['ENETUNREACH', 'Network unreachable'],
  ['EHOSTUNREACH', 'Host unreachable'],
  ['EAI_AGAIN', 'Temporary DNS failure'],
  ['UND_ERR_CONNECT_TIMEOUT', 'Connection timed out'],
  ['UND_ERR_HEADERS_TIMEOUT', 'Response headers timed out'],
  ['UND_ERR_BODY_TIMEOUT', 'Response body timed out'],
  ['UND_ERR_SOCKET', 'Socket closed unexpectedly'],
  ['UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'Incomplete response body'],
  ['ERR_STREAM_PREMATURE_CLOSE', 'Stream closed prematurely'],
]);
const permanentErrors = new Map([
  ['EACCES', 'Permission denied'],
  ['EPERM', 'Operation not permitted'],
  ['ENOSPC', 'No space left on device'],
  ['EDQUOT', 'Disk quota exceeded'],
  ['EROFS', 'Read-only filesystem'],
  ['ENOENT', 'File or directory missing'],
  ['EEXIST', 'Path already exists'],
  ['ENOTDIR', 'Expected a directory'],
  ['ENAMETOOLONG', 'Path too long'],
  ['EMFILE', 'Too many open files'],
  ['EIO', 'I/O error'],
  ['ENOTFOUND', 'Host not found'],
  ['ERR_INVALID_URL', 'Invalid URL'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'Certificate hostname mismatch'],
  ['CERT_HAS_EXPIRED', 'Certificate expired'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', 'Self-signed certificate'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'Self-signed certificate in chain'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'Unable to verify server certificate'],
  ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'Unknown certificate issuer'],
]);

function knownCode(error: unknown, depth = 0): string | undefined {
  if (depth > 5 || !error || typeof error !== 'object') return;
  const { code, cause } = error as NodeJS.ErrnoException;
  if (code && (transientErrors.has(code) || permanentErrors.has(code))) return code;
  if (error instanceof AggregateError) {
    for (const child of error.errors) {
      const nested = knownCode(child, depth + 1);
      if (nested) return nested;
    }
  }
  return knownCode(cause, depth + 1);
}

export function transferError(error: unknown, stage: DownloadStage) {
  const errorCode = knownCode(error);
  const network = stage === 'request' || stage === 'response';
  // Some fetch implementations omit a transport code altogether.
  const retryable = network && (!errorCode || transientErrors.has(errorCode));
  if (errorCode) {
    const reason = permanentErrors.get(errorCode) ?? transientErrors.get(errorCode)!;
    return { stage, errorCode, reason, retryable };
  }
  const reason = network
    ? stage === 'request'
      ? 'Network request failed'
      : 'Response body interrupted'
    : 'Could not save temporary archive';
  return { stage, reason, retryable };
}

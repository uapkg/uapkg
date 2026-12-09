import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveActiveUapkgProfileRoot } from '@uapkg/common';
import { createIoErrorDiagnostic, createManifestWriteErrorDiagnostic, fail, ok, type Result } from '@uapkg/diagnostics';
import type { LockfileSyncIssue } from '#package-manifest/core/LockfileSyncIssue.ts';

const RETAINED_LOGS = 100;
const LOG_NAME =
  /^lockfile-sync-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.log$/;

/** Retain recent lockfile reports across projects in the active user profile. */
export class LockfileSyncIssueWriter {
  public async write(manifestRoot: string, issues: readonly LockfileSyncIssue[]): Promise<Result<string>> {
    const directory = join(resolveActiveUapkgProfileRoot(), 'logs');
    const timestamp = new Date().toISOString().replaceAll(':', '-');
    const logName = `lockfile-sync-${timestamp}-${randomUUID()}.log`;
    const logPath = join(directory, logName);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const lines = issues.map((issue, index) => {
        const packageText = issue.packageName ? ` [${issue.packageName}]` : '';
        return `${index + 1}. [${issue.severity.toUpperCase()} ${issue.code}]${packageText} ${issue.message}`;
      });
      await writeFile(logPath, [resolve(manifestRoot, 'uapkg.lock'), '', ...lines, ''].join('\n'), {
        mode: 0o600,
        flag: 'wx',
      });
    } catch (error) {
      return fail([createManifestWriteErrorDiagnostic(logPath, String(error))]);
    }

    try {
      const entries = await readdir(directory, { withFileTypes: true });
      const otherReports = entries
        .filter((entry) => entry.isFile() && entry.name !== logName && LOG_NAME.test(entry.name))
        .map((entry) => entry.name)
        .sort();
      // Always keep the report we're about to print, including after a clock rollback.
      const expired = otherReports.slice(0, -(RETAINED_LOGS - 1));
      await Promise.all(expired.map((name) => rm(join(directory, name), { force: true })));
    } catch (error) {
      // A rotation failure does not invalidate the new report.
      return ok(logPath, [
        {
          ...createIoErrorDiagnostic(directory, `Could not prune older lockfile reports: ${String(error)}`),
          level: 'warning',
        },
      ]);
    }
    return ok(logPath);
  }
}

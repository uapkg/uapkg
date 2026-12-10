import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { safeJsonParse } from '@uapkg/common';
import {
  createLockfileInvalidDiagnostic,
  createLockfileMissingDiagnostic,
  createManifestReadErrorDiagnostic,
  DiagnosticBag,
  type Result,
} from '@uapkg/diagnostics';
import { type Lockfile, LockfileSchema } from '@uapkg/package-manifest-schema';

const LOCKFILE_FILENAME = 'uapkg.lock';

/**
 * Reads and validates `uapkg.lock` from a given root directory.
 */
export class LockfileReader {
  async readOptional(manifestRoot: string): Promise<Result<Lockfile | null>> {
    const snapshot = await this.readSnapshot(manifestRoot);
    return snapshot.ok ? { ...snapshot, value: snapshot.value.lockfile } : snapshot;
  }

  /** Keep the original bytes for a compare-and-write after plugin installation. */
  async readSnapshot(
    manifestRoot: string,
    { warnIfMissing = true } = {},
  ): Promise<Result<{ lockfile: Lockfile | null; contents: string | null }>> {
    const bag = new DiagnosticBag();
    const filePath = join(manifestRoot, LOCKFILE_FILENAME);

    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (warnIfMissing) bag.add(createLockfileMissingDiagnostic(filePath));
        return bag.toResult({ lockfile: null, contents: null });
      }
      bag.add(createManifestReadErrorDiagnostic(filePath, String(err)));
      return bag.toFailure();
    }

    const parseResult = safeJsonParse<unknown>(raw, filePath);
    if (!parseResult.ok) {
      bag.mergeArray(parseResult.diagnostics);
      return bag.toFailure();
    }

    const validated = LockfileSchema.safeParse(parseResult.value);
    if (!validated.success) {
      const issues = validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
      bag.add(createLockfileInvalidDiagnostic(filePath, issues));
      return bag.toFailure();
    }

    return bag.toResult({ lockfile: validated.data, contents: raw });
  }

  async readRequired(manifestRoot: string): Promise<Result<Lockfile>> {
    const bag = new DiagnosticBag();
    const filePath = join(manifestRoot, LOCKFILE_FILENAME);

    const optionalResult = await this.readOptional(manifestRoot);
    if (!optionalResult.ok) return optionalResult as Result<never>;
    if (optionalResult.value === null) {
      bag.add(createLockfileMissingDiagnostic(filePath, 'error'));
      return bag.toFailure();
    }

    bag.mergeArray(optionalResult.diagnostics);
    return bag.toResult(optionalResult.value);
  }
}

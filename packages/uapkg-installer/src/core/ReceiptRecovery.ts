import { isDeepStrictEqual } from 'node:util';
import type { LockDependency } from '@uapkg/package-manifest-schema';

/** Only an existing lock pin can authorize recovery. An update, removal or new dependency cannot adopt a checkout. */
export function sameLockedSource(previous: LockDependency | undefined, current: LockDependency): boolean {
  return (
    !!previous &&
    !previous.local &&
    !current.local &&
    previous.version === current.version &&
    previous.registry === current.registry &&
    previous.integrity === current.integrity &&
    previous.gitTree === current.gitTree &&
    isDeepStrictEqual(previous.git, current.git) &&
    previous.patch?.digest === current.patch?.digest
  );
}

export function recoveryError(directory: string, cause: unknown) {
  return new Error(
    `Could not recover the installation receipt for "${directory}". ${cause instanceof Error ? cause.message : String(cause)}\n` +
      'The existing files were preserved. Restore the locked files or move this directory aside, then run "uapkg install".',
    { cause },
  );
}

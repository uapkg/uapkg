import { PackageNameSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import { LockDependencySchema } from '#package-manifest-schema/lockfile/LockDependencySchema.ts';

/** Lockfile versions this build understands. Unknown versions fail closed. */
// Version 2 previously identified an obsolete Git dependency format.
export const PATCHED_LOCKFILE_VERSION = 3;
export const SUPPORTED_LOCKFILE_VERSIONS = [1, PATCHED_LOCKFILE_VERSION] as const;

/**
 * Schema for `uapkg.lock`. `lockfileVersion` dispatches exact supported
 * values; an unrecognized version means the lockfile was written by a newer
 * client and must not be reinterpreted.
 */
export const LockfileSchema = z
  .object({
    lockfileVersion: z.literal(SUPPORTED_LOCKFILE_VERSIONS, {
      error: ({ input }) =>
        typeof input === 'number'
          ? `This file uses format ${input}. This version of uapkg supports ${SUPPORTED_LOCKFILE_VERSIONS.join(' and ')}.\nUse the uapkg version that created this lockfile.`
          : `Use a number for lockfileVersion: ${SUPPORTED_LOCKFILE_VERSIONS.join(' or ')}.`,
    }),
    packages: z.record(PackageNameSchema, LockDependencySchema),
    lifecycleRuntimes: z
      .object({
        node: z
          .record(
            z.string().regex(/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))?$/),
            z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/),
          )
          .refine(
            (pins) =>
              Object.entries(pins).every(([selector, version]) =>
                selector.includes('.') ? selector === version : selector === version.split('.')[0],
              ),
            'Node pin must satisfy its selector',
          ),
      })
      .strict()
      .optional(),
  })
  .superRefine((lock, ctx) => {
    const patches = Object.entries(lock.packages).filter(([, entry]) => entry.patch);
    if ((lock.lockfileVersion === PATCHED_LOCKFILE_VERSION) !== patches.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['lockfileVersion'],
        message: patches.length
          ? 'This file contains dependency patches. Set lockfileVersion to 3.'
          : 'This file has no dependency patches. Set lockfileVersion to 1.',
      });
    }
    for (const [name, entry] of patches) {
      if (Boolean(entry.patch?.registryId) === Boolean(entry.git))
        ctx.addIssue({
          code: 'custom',
          path: ['packages', name, 'patch', 'registryId'],
          message: entry.git
            ? 'Remove registryId from this Git patch. uapkg uses the Git source recorded for this package.'
            : 'This registry patch is missing registryId. Use the registry ID recorded in the .patch file.',
        });
    }
  });

export type Lockfile = z.infer<typeof LockfileSchema>;

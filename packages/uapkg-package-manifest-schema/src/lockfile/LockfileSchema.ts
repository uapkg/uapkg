import { ExperimentalSchema, AssetHashSchema, PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import { CatalogEntrySchema, CatalogNameSchema } from '#package-manifest-schema/manifest/DependencySchema.ts';
import { splitOverrideSelector } from '#package-manifest-schema/manifest/ProjectOverride.ts';
import {
  LockDependencySchema,
  LockShardSchema,
  ShardIdSchema,
} from '#package-manifest-schema/lockfile/LockDependencySchema.ts';

/** Lockfile versions this build understands. Unknown versions fail closed. */
// Version 2 previously identified an obsolete Git dependency format.
export const PATCHED_LOCKFILE_VERSION = 3;
export const SOURCE_LOCKFILE_VERSION = 4;
export const WORKSPACE_LOCKFILE_VERSION = 5;
export const SUPPORTED_LOCKFILE_VERSIONS = [
  1,
  PATCHED_LOCKFILE_VERSION,
  SOURCE_LOCKFILE_VERSION,
  WORKSPACE_LOCKFILE_VERSION,
] as const;

const packageKey = PackageNameSchema.transform((name): string => name);
const pluginEdges = z.record(packageKey, PackageVersionSchema);
const workspacePath = z
  .string()
  .min(1)
  .refine(
    (path) => !/[\\:\p{Cc}]/u.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..'),
    'Workspace member paths must be relative to the project.',
  );

/** Package pins stay in packages/shards. Membership and typed edges must survive even for dormant members. */
export const LockedWorkspacesSchema = z.strictObject({
  root: AssetHashSchema,
  members: z.record(
    packageKey,
    z.strictObject({
      path: workspacePath,
      kind: z.enum(['plugin', 'shard']),
      version: PackageVersionSchema,
      integrity: AssetHashSchema,
      dependencies: pluginEdges.optional(),
      devDependencies: pluginEdges.optional(),
      peerDependencies: pluginEdges.optional(),
      shards: z.record(packageKey, ShardIdSchema).optional(),
      shardId: ShardIdSchema.optional(),
    }),
  ),
  catalogs: z.record(
    CatalogNameSchema,
    z.record(
      packageKey,
      z.strictObject({
        declaration: CatalogEntrySchema,
        version: PackageVersionSchema,
        shardId: ShardIdSchema.optional(),
      }),
    ),
  ),
});
export type LockedWorkspaces = z.infer<typeof LockedWorkspacesSchema>;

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
    experimental: ExperimentalSchema.optional(),
    workspaces: LockedWorkspacesSchema.optional(),
    rootShards: z.record(PackageNameSchema, ShardIdSchema).optional(),
    shards: z.record(ShardIdSchema, LockShardSchema).optional(),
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
    const entries = [...Object.values(lock.packages), ...Object.values(lock.shards ?? {})];
    const hasSources = !!lock.shards || !!lock.rootShards || entries.some((entry) => entry.local || entry.shards);
    if (!!lock.workspaces !== (lock.lockfileVersion === WORKSPACE_LOCKFILE_VERSION))
      ctx.addIssue({
        code: 'custom',
        message: 'Workspace metadata requires lockfile version 5. Regenerate uapkg.lock.',
      });
    if (!lock.workspaces && hasSources !== (lock.lockfileVersion === SOURCE_LOCKFILE_VERSION)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Local sources and shards require lockfile version 4. Regenerate uapkg.lock.',
      });
    }
    for (const entry of entries) {
      if (entry.local && (entry.git || entry.gitTree || ('patch' in entry && entry.patch)))
        ctx.addIssue({ code: 'custom', message: 'A local checkout cannot be a Git release or have a patch.' });
    }
    for (const edges of [lock.rootShards, ...entries.map((entry) => entry.shards)]) {
      for (const [name, id] of Object.entries(edges ?? {}))
        if (lock.shards?.[id]?.name !== name)
          ctx.addIssue({ code: 'custom', message: 'Invalid shard reference for ' + name });
    }
    if (lock.workspaces) {
      const packages: Record<string, z.infer<typeof LockDependencySchema>> = lock.packages;
      const plugin = (name: string) => (Object.hasOwn(packages, name) ? packages[name] : undefined);
      const pin = (name: string, id?: string) =>
        id ? (lock.shards?.[id]?.name === name ? lock.shards[id] : undefined) : plugin(name);
      const paths = new Set<string>();
      for (const [name, member] of Object.entries(lock.workspaces.members)) {
        const entry = pin(name, member.shardId);
        if (
          paths.has(member.path) ||
          (member.kind === 'shard') !== !!member.shardId ||
          entry?.local !== member.path ||
          entry.version !== member.version ||
          entry.integrity !== member.integrity
        )
          ctx.addIssue({ code: 'custom', message: 'Invalid workspace source for ' + name });
        paths.add(member.path);
        const children = new Set<string>();
        const dependencies = member.kind === 'plugin' ? plugin(name)?.dependencies : undefined;
        for (const bucket of [member.dependencies, member.devDependencies, member.peerDependencies])
          for (const [child, version] of Object.entries(bucket ?? {})) {
            children.add(child);
            if (dependencies?.[child] !== version || plugin(child)?.version !== version)
              ctx.addIssue({ code: 'custom', message: 'Invalid workspace dependency ' + child + ' for ' + name });
          }
        const shards: Record<string, string> = entry?.shards ?? {};
        if (
          children.size !== Object.keys(dependencies ?? {}).length ||
          Object.keys(shards).length !== Object.keys(member.shards ?? {}).length
        )
          ctx.addIssue({ code: 'custom', message: 'Incomplete workspace dependencies for ' + name });
        for (const [child, id] of Object.entries(member.shards ?? {}))
          if (shards[child] !== id)
            ctx.addIssue({ code: 'custom', message: 'Invalid workspace shard ' + child + ' for ' + name });
      }
      for (const catalog of Object.values(lock.workspaces.catalogs))
        for (const [name, selection] of Object.entries(catalog))
          if (pin(name, selection.shardId)?.version !== selection.version)
            ctx.addIssue({ code: 'custom', message: 'Invalid catalog selection for ' + name });
    }
    if (!lock.workspaces && !hasSources && (lock.lockfileVersion === PATCHED_LOCKFILE_VERSION) !== patches.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['lockfileVersion'],
        message: patches.length
          ? 'This file contains dependency patches. Set lockfileVersion to 3.'
          : 'This file has no dependency patches. Set lockfileVersion to 1.',
      });
    }
    for (const [bucket, items] of [
      ['packages', lock.packages],
      ['shards', lock.shards ?? {}],
    ] as const) {
      for (const [key, entry] of Object.entries(items)) {
        const name = bucket === 'packages' ? key : lock.shards?.[key]?.name;
        if (entry.override && splitOverrideSelector(entry.override)?.name !== name)
          ctx.addIssue({
            code: 'custom',
            path: [bucket, key, 'override'],
            message: 'Override selector does not match the locked package name.',
          });
        if (!entry.patch) continue;
        if (Boolean(entry.patch?.registryId) === Boolean(entry.git))
          ctx.addIssue({
            code: 'custom',
            path: [bucket, key, 'patch', 'registryId'],
            message: entry.git
              ? 'Remove registryId from this Git patch. uapkg uses the Git source recorded for this package.'
              : 'This registry patch is missing registryId. Use the registry ID recorded in the .patch file.',
          });
      }
    }
  });

export type Lockfile = z.infer<typeof LockfileSchema>;

import {
  AssetHashSchema,
  GitCommitSchema,
  PackageNameSchema,
  PackageVersionSchema,
  RegistryIdentifierSchema,
} from '@uapkg/common-schema';
import { z } from 'zod';
import type { LockDependency } from '#package-manifest-schema/lockfile/LockDependencySchema.ts';

export function splitPatchSelector(selector: string) {
  const at = selector.lastIndexOf('@');
  if (at < 1) return undefined;
  const name = PackageNameSchema.safeParse(selector.slice(0, at));
  const revision = selector.slice(at + 1);
  if (!name.success) return undefined;
  if (GitCommitSchema.safeParse(revision).success) return { name: name.data, revision: revision.toLowerCase() };
  if (PackageVersionSchema.safeParse(revision).success) return { name: name.data, revision };
  return undefined;
}

/** A Git checkout is always pinned by its full commit, even when it also declares a version. */
export function patchSelector(name: string, entry: LockDependency): string {
  return name + '@' + (entry.git?.commit.toLowerCase() ?? entry.version);
}

function isRelativeFile(path: string) {
  return !/[\\:\p{Cc}]/u.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

const patchPath = z
  .string()
  .refine(
    isRelativeFile,
    'Put the patch inside the project and use its path from uapkg.json, such as "patches/mesh.patch".',
  );
const pluginFile = z
  .string()
  .min(1)
  .refine(
    isRelativeFile,
    'Use a relative file path with forward slashes. Leave out drive letters, empty path segments, "." and "..".',
  );

const selectorError =
  'Use the exact version or full Git commit from uapkg.lock after the package name, for example mesh@1.4.2.';
export const ProjectPatchesSchema = z.record(
  z.string().refine((key) => splitPatchSelector(key) !== undefined, selectorError),
  patchPath,
  {
    error: (issue) => (issue.code === 'invalid_key' ? selectorError : undefined),
  },
);

export const LockedPatchSchema = z.strictObject({
  path: patchPath,
  digest: AssetHashSchema,
  binaryDigests: z.record(pluginFile, AssetHashSchema),
  registryId: RegistryIdentifierSchema.optional(),
});
export type LockedPatch = z.infer<typeof LockedPatchSchema>;

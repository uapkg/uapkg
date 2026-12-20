import { experimentClaims } from '@uapkg/common-schema';
import { DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import { PublishedManifestSchema, type Dependency } from '@uapkg/package-manifest-schema';
import {
  type ClaimedDependency,
  type PackageClaims,
  PackageClaimsSchema,
} from '#package-claims/schema/PackageClaimsSchema.ts';

function normalizeBucket(bucket: Record<string, Dependency> | undefined): Record<string, ClaimedDependency> {
  const result: Record<string, ClaimedDependency> = {};
  if (!bucket) return result;
  for (const [name, normalized] of Object.entries(bucket)) {
    // `path` is a local install concern and is never part of published claims.
    result[name] = {
      version: normalized.version,
      ...(normalized.alias !== undefined ? { alias: normalized.alias } : {}),
      ...(normalized.registry !== undefined ? { registry: normalized.registry } : {}),
      ...(normalized.git !== undefined ? { git: normalized.git } : {}),
      ...(normalized.branch !== undefined ? { branch: normalized.branch } : {}),
      ...(normalized.commit !== undefined ? { commit: normalized.commit } : {}),
      ...(normalized.subdirectory !== undefined ? { subdirectory: normalized.subdirectory } : {}),
    };
  }
  return result;
}

/**
 * Normalize a parsed packaged-manifest value into publication claims.
 */
export function normalizePackageClaims(rawManifest: unknown): Result<PackageClaims> {
  const bag = new DiagnosticBag();
  const parsed = PublishedManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    bag.addError(
      'CLAIMS_MANIFEST_INVALID',
      `Packaged manifest cannot supply publication claims: ${issues.join('; ')}`,
      {
        issues,
      },
    );
    return bag.toFailure();
  }

  const manifest = parsed.data;
  return ok(
    PackageClaimsSchema.parse({
      name: manifest.name,
      version: manifest.version,
      ...(manifest.kind === 'shard' ? { kind: manifest.kind } : {}),
      ...(manifest.shards ? { shards: normalizeBucket(manifest.shards) } : {}),
      ...experimentClaims(manifest),
      private: manifest.private ?? false,
      dependencies: normalizeBucket(manifest.dependencies),
      devDependencies: normalizeBucket(manifest.devDependencies),
      peerDependencies: normalizeBucket(manifest.peerDependencies),
    }),
  );
}

export type { ClaimedDependency, PackageClaims } from '#package-claims/schema/PackageClaimsSchema.ts';

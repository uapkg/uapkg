import { experimentClaims } from '@uapkg/common-schema';
import { sha256, stableStringify } from '@uapkg/common';
import type { WorkspaceContext } from '@uapkg/package-manifest';
import {
  effectiveShardBuild,
  patchSelector,
  type LockDependency,
  type Lockfile,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import type { InstallerOptions } from '#installer/contracts/InstallerTypes.ts';

function dependencies(manifest: Manifest) {
  const { name, version, kind, dependencies, devDependencies, peerDependencies, shards } = manifest;
  return {
    name,
    version,
    kind,
    ...experimentClaims(manifest),
    dependencies,
    devDependencies,
    peerDependencies,
    shards,
    ...(manifest.kind === 'shard' && { shardType: manifest.shardType, build: effectiveShardBuild(manifest) }),
    ...(manifest.kind === 'project' && {
      overrides: manifest.overrides,
      patchedDependencies: manifest.patchedDependencies,
      workspaces: manifest.workspaces,
      catalog: manifest.catalog,
      catalogs: manifest.catalogs,
    }),
  };
}

export function projectDigest(original: Manifest, context?: WorkspaceContext) {
  const members = Object.fromEntries(
    (context?.members ?? []).map((member) => [member.path, dependencies(member.original)]),
  );
  return sha256(stableStringify({ manifest: dependencies(original), members }));
}

/** A saved patch and an active plugin link can change without resolving the graph.
 * Their current identities are checked against receipts instead. Retain unmatched
 * patch declarations and all version, Git, shard link and destination overrides. */
export function shardInputs(lock: Lockfile, options: InstallerOptions) {
  const manifest = options.workspaces?.original ?? options.manifest;
  if (!manifest || manifest.vendor) return;
  const patches = { ...manifest.patchedDependencies };
  const overrides = { ...manifest.overrides };
  function pin(name: string, entry: LockDependency) {
    const selector = patchSelector(name, entry);
    if (!entry.patch || patches[selector] !== entry.patch.path) return entry;
    delete patches[selector];
    return { ...entry, patch: undefined };
  }
  const packages = Object.entries(lock.packages).map(([name, entry]) => {
    const key = entry.override ?? name;
    const override = overrides[key];
    if (override?.link) {
      if (override.linkOnly) {
        delete overrides[key];
        return [name, pin(name, { ...entry, override: undefined, overrideInputs: undefined })];
      }
      const { link: _link, ...rest } = override;
      overrides[key] = rest;
    }
    return [name, pin(name, entry)];
  });
  const shards = Object.entries(lock.shards ?? {}).map(([id, entry]) => [id, pin(entry.name, entry)]);
  const project = projectDigest(
    manifest.kind === 'project'
      ? {
          ...manifest,
          patchedDependencies: patches,
          overrides,
        }
      : manifest,
    options.workspaces,
  );
  return sha256(
    stableStringify({
      project,
      packages: Object.fromEntries(packages),
      shards: Object.fromEntries(shards),
      rootShards: lock.rootShards,
      workspaces: lock.workspaces,
    }),
  );
}

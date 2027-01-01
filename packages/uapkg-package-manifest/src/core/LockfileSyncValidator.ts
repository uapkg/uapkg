import { isDeepStrictEqual } from 'node:util';
import type { ConfigInstance } from '@uapkg/config';
import type { DiagnosticBag } from '@uapkg/diagnostics';
import type { Lockfile, Manifest } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import type { ResolverOptions } from '#package-manifest/contracts/ManifestTypes.ts';
import { LockfileSync } from '#package-manifest/resolver/LockfileSync.ts';
import { frozenMismatch, lockedSource } from '#package-manifest/resolver/DependencyDiagnostics.ts';
import { Resolver } from '#package-manifest/resolver/Resolver.ts';
import { resolveProjectPatchLock } from '#package-manifest/patch/ProjectPatchLock.ts';
import { LockfileDiffer } from '#package-manifest/core/LockfileDiffer.ts';
import { type LockfileSyncIssue, sortLockfileSyncIssues } from '#package-manifest/core/LockfileSyncIssue.ts';

/** Validate the locked graph and its registry metadata without selecting any upgrades. */
export class LockfileSyncValidator {
  public constructor(
    private readonly registryCore: RegistryCore,
    private readonly resolver: Resolver = new Resolver(registryCore),
    private readonly lockSync = new LockfileSync(),
    private readonly differ = new LockfileDiffer(),
    private readonly config?: InstanceType<typeof ConfigInstance>,
    private readonly workspace = process.cwd(),
  ) {}

  public async collectIssues(
    manifest: Manifest,
    lockfile: Lockfile,
    diagnostics?: DiagnosticBag,
    options?: ResolverOptions,
  ): Promise<LockfileSyncIssue[]> {
    const issues: LockfileSyncIssue[] = [];
    const registries = this.config?.get('registries');
    for (const registry of new Set(
      Object.values(lockfile.packages)
        .filter((entry) => !entry.git && !entry.local)
        .map((entry) => entry.registry),
    )) {
      if (registries && typeof registries === 'object' && !Object.hasOwn(registries, registry)) {
        issues.push({
          severity: 'error',
          code: 'LOCKFILE_REGISTRY_UNCONFIGURED',
          message: `Registry "${registry}" is referenced by the lockfile but is not configured.`,
        });
      }
    }
    const configuredRegistry = this.config?.get('registry');
    const graph = await this.resolver.resolve(manifest, {
      ...options,
      workspace: this.workspace,
      gitDefaultRegistry:
        options?.gitDefaultRegistry ?? (typeof configuredRegistry === 'string' ? configuredRegistry : undefined),
      previousLockfile: lockfile,
      frozen: true,
      overrides: options?.overrides ?? (manifest.kind === 'project' ? manifest.overrides : undefined),
    });
    for (const diagnostic of graph.diagnostics) {
      const { code, message } = diagnostic;
      // Pin failures belong in the lock report only. Keep real resolution failures
      // available to callers with their original diagnostic and hint.
      if (
        diagnostic.code === 'LOCKFILE_PACKAGE_MISSING' ||
        diagnostic.code === 'LOCKFILE_SOURCE_MISMATCH' ||
        diagnostic.code === 'LOCKFILE_VERSION_MISMATCH'
      ) {
        issues.push({ severity: 'error', code, message, ...diagnostic.data });
        continue;
      }
      if (diagnostic.code === 'REGISTRY_UNREACHABLE' && diagnostic.level === 'error') {
        // Keep validation blocked for callers that only inspect the issue list.
        // An inaccessible registry provides no evidence that a pin changed.
        issues.push({ severity: 'error', code, message });
        diagnostics?.add({
          ...diagnostic,
          hint: [
            'Frozen lockfile validation could not be completed. Restore registry access and retry `uapkg install --frozen`.',
            diagnostic.hint,
          ]
            .filter(Boolean)
            .join('\n'),
        });
        continue;
      }
      diagnostics?.add(diagnostic);
      if (!graph.ok && diagnostic.level === 'error')
        issues.push({ severity: 'error', code: `LOCKFILE_EXPECTED_${code}`, message });
    }
    if (!graph.ok) return sortLockfileSyncIssues(issues);

    const upstream = this.lockSync.buildLockfile(graph.value);
    const patched = await resolveProjectPatchLock(this.workspace, manifest, upstream, lockfile, this.registryCore);
    if (!patched.ok) {
      for (const issue of patched.diagnostics)
        issues.push({ severity: 'error', code: issue.code, message: issue.message });
      return sortLockfileSyncIssues(issues);
    }
    const diff = this.differ.diff(lockfile, patched.value);
    if (diff.experimentsChanged)
      issues.push({
        severity: 'error',
        code: 'LOCKFILE_EXPERIMENT_MISMATCH',
        message: 'Experimental settings differ from uapkg.lock. Run uapkg install.',
      });
    if (diff.workspacesChanged)
      issues.push({
        severity: 'error',
        code: 'LOCKFILE_WORKSPACE_MISMATCH',
        message: 'Workspace membership, declarations or catalog selections differ from uapkg.lock. Run uapkg install.',
      });
    if (diff.shardsChanged)
      issues.push({
        severity: 'error',
        code: 'LOCKFILE_SHARD_MISMATCH',
        message: 'The shard graph differs from uapkg.lock. Run uapkg install.',
      });
    for (const { name } of diff.removed) {
      issues.push({
        severity: 'error',
        code: 'LOCKFILE_PACKAGE_EXTRA',
        packageName: name,
        message: `uapkg.lock includes "${name}" even though uapkg.json does not require it directly or through another package.`,
      });
    }
    for (const { name } of diff.added) {
      issues.push({
        severity: 'error',
        code: 'LOCKFILE_PACKAGE_MISSING',
        packageName: name,
        message: `"${name}" is missing from the lockfile.`,
      });
    }
    for (const { name, previous, current } of diff.updated) {
      // A registry release can have the same version as a previous Git pin.
      if (
        previous &&
        current &&
        (previous.local !== current.local || !!previous.git !== !!current.git || previous.registry !== current.registry)
      ) {
        const mismatch = frozenMismatch(name, previous, lockedSource(current), 'source');
        issues.push({ severity: 'error', code: mismatch.code, message: mismatch.message, ...mismatch.data });
        continue;
      }
      let field = 'dependency graph';
      let code = 'LOCKFILE_PACKAGE_MISMATCH';
      if (previous?.integrity !== current?.integrity) {
        field = 'integrity hash';
        code = 'LOCKFILE_INTEGRITY_MISMATCH';
      } else if (previous?.gitTree !== current?.gitTree) {
        field = 'Git tree';
        code = 'LOCKFILE_GITTREE_MISMATCH';
      } else if (!isDeepStrictEqual(previous?.patch, current?.patch)) {
        field = 'project patch';
        code = 'LOCKFILE_PATCH_MISMATCH';
      }
      issues.push({
        severity: 'error',
        code,
        packageName: name,
        message: `The locked ${field} of "${name}" differs from the resolved source.`,
      });
    }
    return sortLockfileSyncIssues(issues);
  }

  public topIssues(issues: readonly LockfileSyncIssue[], count: number): readonly LockfileSyncIssue[] {
    return sortLockfileSyncIssues(issues).slice(0, count);
  }
}

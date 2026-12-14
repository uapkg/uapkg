import { resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PackageNameSchema } from '@uapkg/common-schema';
import { DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import {
  defaultPluginInstallPath,
  LockedPatchSchema,
  PATCHED_LOCKFILE_VERSION,
  patchSelector,
  splitPatchSelector,
  type Lockfile,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { readProjectPatch, patchBase, assertPatchBase } from '#package-manifest/patch/PluginPatch.ts';

function lockWithPatches(upstream: Lockfile, packages: Lockfile['packages']): Lockfile {
  const hasPatches = Object.values(packages).some((entry) => entry.patch);
  return { ...upstream, lockfileVersion: hasPatches ? PATCHED_LOCKFILE_VERSION : 1, packages };
}

/** Drop only the patch pins that the installer actually fell back from. */
export function omitFailedPatchPins(lockfile: Lockfile, names: readonly string[]): Result<Lockfile> {
  const bag = new DiagnosticBag();
  const packages = { ...lockfile.packages };
  for (const name of new Set(names)) {
    const key = PackageNameSchema.safeParse(name);
    if (!key.success || !Object.hasOwn(packages, key.data) || !packages[key.data].patch) {
      bag.addError('PROJECT_PATCH_INVALID', `Cannot omit an unplanned patch for "${name}" from uapkg.lock.`, {
        packageName: name,
      });
      return bag.toFailure();
    }
    const { patch: _patch, ...upstream } = packages[key.data];
    packages[key.data] = upstream;
  }
  return ok(lockWithPatches(lockfile, packages));
}

/** Managed plugin trees may be replaced on update or removal. Store the game's patch independently. */
export function assertProjectPatchLocation(
  workspace: string,
  path: string,
  manifest: Manifest,
  lockfile: Lockfile,
  previous?: Lockfile | null,
): void {
  const locations = new Set<string>();
  for (const [name, entry] of [...Object.entries(previous?.packages ?? {}), ...Object.entries(lockfile.packages)]) {
    locations.add(defaultPluginInstallPath(name));
    if (entry.git?.path) locations.add(entry.git.path);
  }
  if (manifest.kind === 'project') {
    // A stale selector may be the last mention of an installed plugin.
    for (const selector of Object.keys(manifest.patchedDependencies ?? {})) {
      const target = splitPatchSelector(selector);
      if (target) locations.add(defaultPluginInstallPath(target.name));
    }
    for (const bucket of [
      manifest.overrides,
      manifest.dependencies,
      manifest.devDependencies,
      manifest.peerDependencies,
    ]) {
      for (const [name, declaration] of Object.entries(bucket ?? {})) {
        locations.add(defaultPluginInstallPath(name));
        if (declaration.path) locations.add(declaration.path);
      }
    }
    for (const override of Object.values(manifest.overrides ?? {})) if (override.local) locations.add(override.local);
  }
  assertPatchOutsidePluginDirectories(workspace, path, locations);
}

export function assertPatchOutsidePluginDirectories(
  workspace: string,
  path: string,
  locations: Iterable<string>,
): void {
  const candidate = resolve(workspace, path).normalize('NFC').toLowerCase();
  for (const location of locations) {
    const root = resolve(workspace, location).normalize('NFC').toLowerCase();
    if (candidate === root || candidate.startsWith(root + sep))
      throw new Error(
        `Store "${path}" outside the plugin directory "${location}". Update its path in patchedDependencies in uapkg.json.`,
      );
  }
}

/** Check project-owned patch files against the upstream graph before any install or lockfile writes. */
export async function resolveProjectPatchLock(
  workspace: string,
  manifest: Manifest,
  upstream: Lockfile,
  previous: Lockfile | null,
  registryCore: RegistryCore,
  mode: 'frozen' | 'refresh' | 'allow-unused' = 'frozen',
  operation?: { readonly name: string; readonly allowAbsent: boolean },
): Promise<Result<Lockfile>> {
  const bag = new DiagnosticBag();
  if (manifest.kind === 'project') {
    for (const [name, override] of Object.entries(manifest.overrides ?? {})) {
      if (override.local && !Object.hasOwn(upstream.packages, name)) {
        bag.addError(
          'LOCAL_OVERRIDE_NOT_LOCKED',
          operation?.name === name && !operation.allowAbsent
            ? `The project does not depend on "${name}". Add the package to uapkg.json before linking it.`
            : `The project links "${name}" but does not depend on it. Add the dependency to uapkg.json or remove overrides.${name}.`,
          { packageName: name },
        );
        return bag.toFailure();
      }
    }
  }
  const declarations = manifest.kind === 'project' ? manifest.patchedDependencies : undefined;
  if (!declarations || !Object.keys(declarations).length) return ok(upstream);
  const packages = { ...upstream.packages };
  for (const [selector, path] of Object.entries(declarations)) {
    const failurePrefix = `Cannot use patch ${path} for ${selector}: `;
    try {
      const key = splitPatchSelector(selector);
      if (key && operation?.allowAbsent && key.name === operation.name && !Object.hasOwn(packages, key.name)) continue;
      assertProjectPatchLocation(workspace, path, manifest, upstream, previous);
      if (!key) throw new Error('Use the exact package version or Git commit in patchedDependencies.');
      const entry = Object.hasOwn(packages, key.name) ? packages[key.name] : undefined;
      if (!entry || key.revision !== (entry.git?.commit.toLowerCase() ?? entry.version)) {
        const target = entry && patchSelector(key.name, entry);
        if (mode === 'allow-unused') {
          const { base } = await readProjectPatch(workspace, path);
          if (base.name !== key.name || (base.git?.commit.toLowerCase() ?? base.version) !== key.revision)
            throw new Error(
              `"${path}" contains a patch for ${base.name}@${base.git?.commit ?? base.version}. Check the path for ${selector} in patchedDependencies in uapkg.json.`,
            );
          bag.addWarning(
            'PROJECT_PATCH_UNUSED',
            `Skipping unused patch "${path}" for ${selector}. ` +
              (target ? `This project resolves ${target}.` : `This project does not depend on ${key.name}.`),
            { packageName: key.name, selector, path, ...(target && { resolvedTarget: target }) },
          );
          continue;
        }
        const reason = target
          ? `This project resolves ${target}, but the patch targets ${selector}.\n` +
            `To keep using this patch, select ${selector} in uapkg.json. To use ${target}, run "uapkg patch remove ${key.name}" and retry.`
          : `This project does not depend on the package. Add it to uapkg.json or run "uapkg patch remove ${key.name}" to remove its saved patch.`;
        bag.addError(
          'PROJECT_PATCH_INVALID',
          failurePrefix + reason,
          { selector, path },
          mode === 'refresh' && !operation
            ? 'To keep the declaration and skip unused patches for this run, rerun this command with --allow-unused-patches.'
            : undefined,
        );
        return bag.toFailure();
      }
      if (entry.patch) throw new Error(`More than one patch targets ${key.name}. Combine the changes into one patch.`);
      let registryId: string | undefined;
      if (!entry.git) {
        const registry = registryCore.getOrCreateRegistry(entry.registry);
        if (!registry.ok) return registry;
        registryId = registry.value.id;
      }
      const expected = patchBase(key.name, entry, registryId);
      const old = previous && Object.hasOwn(previous.packages, key.name) ? previous.packages[key.name] : undefined;
      if (old?.patch?.path === path) {
        const priorBase = patchBase(key.name, old, old.patch.registryId);
        const suspended = manifest.kind === 'project' && manifest.overrides?.[key.name]?.local;
        // A single-plugin activation cannot apply or verify an unrelated plugin's edited patch.
        if (suspended || (operation && operation.name !== key.name && isDeepStrictEqual(priorBase, expected))) {
          assertPatchBase(priorBase, expected);
          packages[key.name] = { ...entry, patch: old.patch };
          continue;
        }
      }
      const patch = await readProjectPatch(workspace, path);
      assertPatchBase(patch.base, expected);
      const locked = LockedPatchSchema.parse({
        path,
        digest: patch.digest,
        binaryDigests: patch.binaryDigests,
        ...(registryId ? { registryId } : {}),
      });
      if (mode === 'frozen' && old?.patch?.path === path && !isDeepStrictEqual(old.patch, locked)) {
        bag.addError(
          'PROJECT_PATCH_INVALID',
          `Patch "${path}" does not match uapkg.lock. Run "uapkg install" to verify the patch and update uapkg.lock before the next frozen install.`,
          { selector, path },
        );
        return bag.toFailure();
      }
      packages[key.name] = { ...entry, patch: locked };
    } catch (error) {
      bag.addError('PROJECT_PATCH_INVALID', failurePrefix + (error instanceof Error ? error.message : String(error)), {
        selector,
        path,
      });
      return bag.toFailure();
    }
  }
  return bag.toResult(lockWithPatches(upstream, packages));
}

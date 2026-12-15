import { createUnresolvedRegistryDiagnostic, fail, ok, type Result } from '@uapkg/diagnostics';
import type { PackageRegistryManifest, RegistryCore } from '@uapkg/registry-core';
import type { ResolverOptions } from '#package-manifest/contracts/ManifestTypes.ts';

/** Reuse the record that determined the dependency section, scoped to this registry and package. */
export async function readRegistryPackage(
  core: RegistryCore,
  registry: string,
  name: string,
  prefetched?: ResolverOptions['prefetchedPackage'],
): Promise<Result<PackageRegistryManifest>> {
  if (prefetched?.registry === registry && prefetched.name === name) return ok(prefetched.manifest);
  const instance = core.getOrCreateRegistry(registry);
  if (!instance.ok) return fail([createUnresolvedRegistryDiagnostic(registry, name)]);
  return instance.value.getPackageManifest(name, registry);
}

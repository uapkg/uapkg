import { manifestContext, sameExperiments, type Experimental } from '@uapkg/common-schema';
import { createDiagnostic, type Diagnostic } from '@uapkg/diagnostics';
import type { Manifest } from '#package-manifest-schema/manifest/ManifestSchema.ts';
import type { Lockfile } from '#package-manifest-schema/lockfile/LockfileSchema.ts';
import { ignoredExperimentSettings, type RuntimeInput } from '#package-manifest-schema/manifest/ShardBuildSchema.ts';

type Participant = { name: string; experimental?: Experimental };
export class ExperimentError extends Error {
  readonly diagnostic: Diagnostic;
  constructor(diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.diagnostic = diagnostic;
  }
}

/** Authorize every edge, even when a previous consumer already resolved the child. */
export function authorizeDependency(
  parent: Participant,
  child: Participant,
  path: () => string[] = () => [parent.name, child.name],
) {
  if (!child.experimental) return;
  const consumer = manifestContext(parent);
  for (const feature of manifestContext(child).experiments.enabled()) {
    if (feature.propagation !== 'dependency-chain' || consumer.experiments.has(feature)) continue;
    const chain = path();
    throw new ExperimentError(
      createDiagnostic(
        'EXPERIMENTAL_FEATURE_REQUIRED',
        'error',
        chain.join(' -> ') +
          ': ' +
          child.name +
          ' requires experimental.' +
          feature.id +
          '. ' +
          parent.name +
          ' must explicitly authorize it in uapkg.json. Use a compatible dependency or ask the owner of ' +
          parent.name +
          ' to add "experimental": {"' +
          feature.id +
          '": true}. This experiment is unstable, may be removed and is not recommended for production.',
        { feature: feature.id, parent: parent.name, dependency: child.name, path: chain },
      ),
    );
  }
}

export function experimentWarnings(root: Participant, children: Iterable<Participant> = []): Diagnostic[] {
  const owners = [root, ...children];
  return manifestContext(root)
    .experiments.enabled()
    .map((feature) =>
      createDiagnostic(
        'EXPERIMENTAL_FEATURE_ENABLED',
        'warning',
        feature.title +
          ' (experimental.' +
          feature.id +
          ') is unstable, may be changed or removed, and is not recommended for production projects. ' +
          feature.warning,
        {
          feature: feature.id,
          packages: owners
            .filter((item) => manifestContext(item).experiments.has(feature))
            .map((item) => item.name)
            .sort(),
        },
      ),
    );
}
export function ignoredSettingsWarnings(manifest: Participant & RuntimeInput & { kind?: string }): Diagnostic[] {
  if (manifest.kind !== 'shard') return [];
  return ignoredExperimentSettings(manifest).map(({ feature, path }) =>
    createDiagnostic(
      'EXPERIMENTAL_SETTING_IGNORED',
      'warning',
      manifest.name +
        ': ignored ' +
        path +
        ' because experimental.' +
        feature.id +
        ' is disabled. Enable it to use this setting.',
      { feature: feature.id, packageName: manifest.name, path },
    ),
  );
}

export function validateLockedExperiments(root: Manifest, lock: Lockfile) {
  if (!sameExperiments(root, lock)) throw new Error('Experimental settings differ from uapkg.lock. Run uapkg install.');
  const plugins = new Map(Object.entries(lock.packages).map(([name, p]) => [name, { name, ...p }]));
  const shards = lock.shards ?? {};
  function edges(owner: Participant, dependencies: Iterable<string>, references: Record<string, string> = {}) {
    for (const name of dependencies) {
      const child = plugins.get(name);
      if (child) authorizeDependency(owner, child);
    }
    for (const id of Object.values(references)) if (shards[id]) authorizeDependency(owner, shards[id]);
  }
  for (const bucket of [root.dependencies, root.devDependencies, root.peerDependencies])
    edges(root, Object.keys(bucket ?? {}));
  edges(root, [], lock.rootShards);
  for (const [name, member] of Object.entries(lock.workspaces?.members ?? {})) {
    const child = member.shardId ? shards[member.shardId] : plugins.get(name);
    if (child) authorizeDependency(root, child);
  }
  for (const node of plugins.values()) edges(node, Object.keys(node.dependencies ?? {}), node.shards);
  for (const node of Object.values(shards)) edges(node, [], node.shards);
  return experimentWarnings(root, [...plugins.values(), ...Object.values(shards)]);
}

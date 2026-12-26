import { createDiagnostic, type DiagnosticByCode, type LockfileSource } from '@uapkg/diagnostics';
import type { LockDependency } from '@uapkg/package-manifest-schema';
import type { GitSource, GitSourceSnapshot } from '#package-manifest/git/GitSource.ts';

export type PinDiagnostic = DiagnosticByCode<
  'LOCKFILE_PACKAGE_MISSING' | 'LOCKFILE_SOURCE_MISMATCH' | 'LOCKFILE_VERSION_MISMATCH'
>;

// Keep installation paths and registry defaults out of Git provider diagnostics.
export function gitLocation({ url, branch, commit, subdirectory }: GitSource) {
  return { url, ...(branch && { branch }), ...(commit && { commit }), ...(subdirectory && { subdirectory }) };
}

export function lockedSource(entry: LockDependency): LockfileSource {
  const { git, local, version, registry } = entry;
  if (local) return { kind: 'local', path: local, version };
  if (git) {
    // A resolved commit alone cannot distinguish a floating HEAD from an explicit pin.
    const selectors = entry.gitSelectors ?? (!git.branch && !git.requestedCommit ? ['HEAD'] : undefined);
    return { kind: 'git', ...gitLocation(git), ...(selectors && { selectors }), ...(!git.plain && { version }) };
  }
  return { kind: 'registry', registry, version };
}

function describe(source: LockfileSource): string {
  const version = source.version ? ` at version ${source.version}` : '';
  if (source.kind === 'local') return `local checkout "${source.path}"${version}`;
  if (source.kind === 'registry') {
    const ranges = source.ranges?.join(' and ');
    return `registry "${source.registry}"${ranges ? ' matching ' + ranges : version}`;
  }
  const folder = source.subdirectory ? ` in "${source.subdirectory}"` : '';
  const selectors = source.selectors?.map((s) => (s.startsWith('commit:') ? 'commit' : s)).join(', ') ?? source.branch;
  const revision = [selectors, source.commit?.slice(0, 12)].filter(Boolean).join(', ') || 'HEAD';
  const context = source.registryContext ? ` with dependency registry "${source.registryContext}"` : '';
  return `Git "${source.url}"${folder} (${revision})${version}${context}`;
}

/** Explain an already rejected pin using the original entry, including non-reusable sources. */
export function frozenMismatch(
  packageName: string,
  previous: LockDependency | undefined,
  requested: LockfileSource,
  reason: 'source' | 'version',
): PinDiagnostic {
  if (!previous) {
    return createDiagnostic(
      'LOCKFILE_PACKAGE_MISSING',
      'error',
      `"${packageName}" is missing from uapkg.lock. Requested ${describe(requested)}.`,
      { packageName, requested },
    );
  }
  const locked = lockedSource(previous);
  if (locked.kind === 'git' && requested.kind === 'git' && requested.registryContext)
    locked.registryContext = previous.registry;
  const detail = `Locked ${describe(locked)}. Requested ${describe(requested)}.`;
  const data = { packageName, locked, requested };
  return reason === 'source'
    ? createDiagnostic(
        'LOCKFILE_SOURCE_MISMATCH',
        'error',
        `The source for "${packageName}" has changed. ${detail}`,
        data,
      )
    : createDiagnostic(
        'LOCKFILE_VERSION_MISMATCH',
        'error',
        `The version for "${packageName}" differs from uapkg.lock. ${detail}`,
        data,
      );
}

export function frozenGitMismatch(
  packageName: string,
  previous: LockDependency | undefined,
  source: GitSource,
  registry: string,
) {
  const contextChanged = previous?.git && previous.registry !== registry;
  return frozenMismatch(
    packageName,
    previous,
    {
      kind: 'git',
      ...gitLocation(source),
      ...(contextChanged && { registryContext: registry }),
    },
    'source',
  );
}

export function gitVersionConflict(
  packageName: string,
  source: GitSource,
  snapshot: GitSourceSnapshot,
  ranges: string[],
  peers: { consumer: string; range: string }[],
): DiagnosticByCode<'GIT_VERSION_CONFLICT'> {
  const version = snapshot.manifest?.version;
  const provider = { ...gitLocation(source), commit: snapshot.commit, ...(version && { version }) };
  const requirements = ranges.map((range) => {
    const consumers = peers.filter((peer) => peer.range === range).map((peer) => `"${peer.consumer}"`);
    return consumers.length ? `peer requirement ${range} from ${consumers.join(', ')}` : `version requirement ${range}`;
  });
  const reason = version ? 'does not satisfy' : 'has no declared version to check against';
  return createDiagnostic(
    'GIT_VERSION_CONFLICT',
    'error',
    `Package "${packageName}" from ${describe({ kind: 'git', ...provider })} ${reason} the ${requirements.join(' and ')}.`,
    { packageName, ...provider, ranges, ...(peers.length && { peers }) },
    version
      ? 'Select a compatible Git revision or update the dependency requirements.'
      : 'Select a Git revision with a uapkg.json that declares a compatible version.',
  );
}

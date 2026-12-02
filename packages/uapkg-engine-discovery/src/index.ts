import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { readText, record, statIfPresent } from '#discovery/files.ts';
import { registeredRoots } from '#discovery/registrations.ts';
import { readVersion, type EngineVersion } from '#discovery/version.ts';

export type { EngineVersion } from '#discovery/version.ts';

type SearchFailure = { readonly status: 'project-not-found' | 'ambiguous-project' | 'read-failed' };
type DescriptorFailure = { readonly status: 'invalid-project' | 'read-failed'; readonly projectPath: string };
export type ProjectSearchResult = { readonly status: 'project'; readonly projectPath: string } | SearchFailure;
export interface ProjectEngineAssociation {
  readonly status: 'association';
  readonly projectPath: string;
  readonly engineAssociation?: string;
  readonly legacyEngineVersion?: string;
}
export type EngineAssociationResult = ProjectEngineAssociation | DescriptorFailure;
export type EngineDiscoveryResult = (
  | { readonly status: 'found'; readonly root: string; readonly version: EngineVersion }
  | { readonly status: 'metadata-unavailable'; readonly root: string }
  | {
      readonly status:
        | SearchFailure['status']
        | DescriptorFailure['status']
        | 'engine-association-not-set'
        | 'engine-not-found'
        | 'time-cutoff';
      readonly root?: string;
    }
) & { readonly projectPath?: string };

// Store the pending promise so concurrent consumers share the filesystem/registration reads too.
function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let result = cache.get(key);
  if (!result) {
    result = load();
    cache.set(key, result);
  }
  return result;
}

const searches = new Map<string, Promise<ProjectSearchResult>>();
const descriptors = new Map<string, Promise<EngineAssociationResult>>();
const metadata = new Map<string, Promise<EngineDiscoveryResult>>();
const engines = new Map<string, Promise<EngineDiscoveryResult>>();

/** Inspect each directory's immediate entries, starting at dir and stopping at the first matching level. */
export function findNearestUProject(dir = process.cwd()): Promise<ProjectSearchResult> {
  const absolute = resolve(dir);
  return cached(searches, absolute, async () => {
    try {
      const projects: string[] = [];
      for (const entry of await readdir(absolute, { withFileTypes: true })) {
        if (!entry.name.toLowerCase().endsWith('.uproject')) continue;
        const filename = join(absolute, entry.name);
        if (entry.isFile() || (entry.isSymbolicLink() && (await statIfPresent(filename))?.isFile())) {
          projects.push(filename);
        }
      }
      if (projects.length > 1) return { status: 'ambiguous-project' };
      if (projects.length === 1) return { status: 'project', projectPath: projects[0] };
      const parent = dirname(absolute);
      return parent === absolute ? { status: 'project-not-found' } : findNearestUProject(parent);
    } catch {
      return { status: 'read-failed' };
    }
  });
}

export function readEngineAssociation(projectPath: string): Promise<EngineAssociationResult> {
  const absolute = resolve(projectPath);
  return cached(descriptors, absolute, async () => {
    let text: string | undefined;
    try {
      text = await readText(absolute);
    } catch {
      return { status: 'read-failed', projectPath: absolute };
    }
    if (text === undefined) return { status: 'read-failed', projectPath: absolute };
    try {
      const project: unknown = JSON.parse(text);
      if (!record(project)) return { status: 'invalid-project', projectPath: absolute };
      return {
        status: 'association',
        projectPath: absolute,
        engineAssociation: typeof project.EngineAssociation === 'string' ? project.EngineAssociation : undefined,
        legacyEngineVersion: typeof project.EngineVersion === 'string' ? project.EngineVersion : undefined,
      };
    } catch {
      return { status: 'invalid-project', projectPath: absolute };
    }
  });
}

async function validateRoot(candidate: string): Promise<string | undefined> {
  if (!isAbsolute(candidate)) return undefined;
  // Accept ATO registrations that already point at Engine, in addition to UE's normal installation root.
  const roots = basename(candidate).toLowerCase() === 'engine' ? [candidate, dirname(candidate)] : [candidate];
  for (const root of roots) {
    const [binaries, build] = await Promise.all([
      statIfPresent(join(root, 'Engine', 'Binaries')),
      statIfPresent(join(root, 'Engine', 'Build')),
    ]);
    if (binaries?.isDirectory() && build?.isDirectory()) return realpath(root);
  }
  return undefined;
}

function fromRoot(root: string): Promise<EngineDiscoveryResult> {
  return cached(metadata, root, async () => {
    return { ...(await readVersion(root)), root };
  });
}

async function fromIdentifier(id: string): Promise<EngineDiscoveryResult> {
  const { roots, readFailed } = await registeredRoots(id);
  for (const candidate of roots) {
    const root = await validateRoot(candidate);
    if (root) return fromRoot(root);
  }
  return { status: readFailed ? 'read-failed' : 'engine-not-found' };
}

async function resolveAssociation(id: string, project?: ProjectEngineAssociation): Promise<EngineDiscoveryResult> {
  try {
    if (id) {
      if (!/[\\/]/u.test(id)) return await fromIdentifier(id);
      const path = id.replace(/[\\/]/gu, sep);
      const base = project && dirname(project.projectPath);
      if (!isAbsolute(path) && base === undefined) return { status: 'engine-not-found' };
      const candidate = resolve(base ?? '', path);
      const root = await validateRoot(candidate);
      return root ? fromRoot(root) : { status: 'engine-not-found' };
    }
    if (project) {
      let parent = dirname(resolve(project.projectPath));
      while (dirname(parent) !== parent) {
        parent = dirname(parent);
        const root = await validateRoot(parent);
        if (root) return fromRoot(root);
      }
      // DesktopPlatform supports project descriptors predating EngineAssociation for UE 4.0.
      if (/^4\.0\.\d+-0*[1-9]\d*(?:\+.*)?$/u.test(project.legacyEngineVersion ?? ''))
        return await fromIdentifier('4.0');
    }
    return { status: 'engine-association-not-set' };
  } catch {
    return { status: 'read-failed' };
  }
}

/** Bare strings can identify registered installations or absolute paths. Relative paths need a project descriptor. */
export function discoverEngine(association: EngineAssociationResult | string): Promise<EngineDiscoveryResult> {
  if (typeof association !== 'string' && association.status !== 'association') return Promise.resolve(association);
  const project = typeof association === 'string' ? undefined : association;
  const id = typeof association === 'string' ? association : (association.engineAssociation ?? '');
  const context = !id || /[\\/]/u.test(id) ? project?.projectPath : undefined;
  const cacheKey = JSON.stringify([id, context, !id && project?.legacyEngineVersion]);
  const result = cached(engines, cacheKey, () => resolveAssociation(id, project));
  return project ? result.then((engine) => ({ ...engine, projectPath: project.projectPath })) : result;
}

export async function discoverProjectEngine(dir = process.cwd()): Promise<EngineDiscoveryResult> {
  const project = await findNearestUProject(dir);
  if (project.status !== 'project') return project;
  return discoverEngine(await readEngineAssociation(project.projectPath));
}

/** Session wire format. Keep branch text opaque; return only a fixed reason when discovery fails. */
export function formatEngineAgent(result: EngineDiscoveryResult): string {
  if (result.status !== 'found') return 'discovery/' + result.status;
  const { major, minor, patch, branch } = result.version;
  const prefix = [major, minor, patch].join('.') + '/';
  // JSON can contain NUL and isolated UTF-16 surrogates. PostgreSQL text/jsonb cannot store either.
  const safeBranch = branch.replaceAll('\0', '\uFFFD').replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  if (prefix.length + safeBranch.length <= 127) return prefix + safeBranch;
  const truncated = safeBranch.slice(0, 127 - prefix.length - 3).replace(/[\uD800-\uDBFF]$/u, '');
  return prefix + truncated + '...';
}

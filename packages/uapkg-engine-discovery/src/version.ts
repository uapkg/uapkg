import { join } from 'node:path';
import { readText, record } from '#discovery/files.ts';

export interface EngineVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly branch: string;
  readonly changelist?: number;
  readonly compatibleChangelist?: number;
  readonly isLicenseeVersion?: boolean;
  readonly isPromotedBuild?: boolean;
  readonly buildId?: string;
  readonly source: 'Build.version' | 'Version.h';
}

function unsigned(value: unknown, max = 0xffffffff): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
  if (value === 0 || value === false) return false;
  if (value === 1 || value === true) return true;
  return undefined;
}

function parseVersion(data: unknown, source: EngineVersion['source']): EngineVersion | undefined {
  if (!record(data)) return undefined;
  const major = unsigned(data.MajorVersion, 0xffff);
  const minor = unsigned(data.MinorVersion, 0xffff);
  const patch = unsigned(data.PatchVersion, 0xffff);
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  return {
    major,
    minor,
    patch,
    source,
    branch: typeof data.BranchName === 'string' ? data.BranchName : '',
    changelist: unsigned(data.Changelist),
    compatibleChangelist: unsigned(data.CompatibleChangelist),
    isLicenseeVersion: flag(data.IsLicenseeVersion),
    isPromotedBuild: flag(data.IsPromotedBuild),
    buildId: typeof data.BuildId === 'string' ? data.BuildId : undefined,
  };
}

function parseHeader(header: string): EngineVersion | undefined {
  // Read literal defines only. Build scripts, includes and C preprocessor expressions are never evaluated.
  const definitions = new Map<string, string>();
  for (const line of header.replace(/\/\*[\s\S]*?\*\//gu, ' ').split(/\r?\n/u)) {
    const match = /^\s*#\s*define\s+([A-Z_]+)\s+(\d+|"(?:[^"\\]|\\.)*")\s*(?:\/\/.*)?$/u.exec(line);
    if (match) definitions.set(match[1], match[2]);
  }
  const number = (name: string) => {
    const value = definitions.get(name);
    return value === undefined ? undefined : Number(value);
  };
  const branch = definitions.get('BRANCH_NAME');
  return parseVersion(
    {
      MajorVersion: number('ENGINE_MAJOR_VERSION'),
      MinorVersion: number('ENGINE_MINOR_VERSION'),
      PatchVersion: number('ENGINE_PATCH_VERSION'),
      Changelist: number('BUILT_FROM_CHANGELIST'),
      CompatibleChangelist: number('ENGINE_COMPATIBLE_CL_VERSION'),
      IsLicenseeVersion: number('ENGINE_IS_LICENSEE_VERSION'),
      BranchName: branch?.startsWith('"') ? branch.slice(1, -1).replace(/\\(["\\])/gu, '$1') : undefined,
    },
    'Version.h',
  );
}

type VersionReadResult =
  | { status: 'found'; version: EngineVersion }
  | { status: 'metadata-unavailable' }
  | { status: 'read-failed' };

export async function readVersion(root: string): Promise<VersionReadResult> {
  let readFailed = false;
  let json: string | undefined;
  try {
    json = await readText(join(root, 'Engine', 'Build', 'Build.version'));
  } catch {
    readFailed = true;
  }
  if (json !== undefined) {
    try {
      const version = parseVersion(JSON.parse(json) as unknown, 'Build.version');
      if (version) return { status: 'found', version };
    } catch {
      // An old or partially installed engine can still have a usable version header.
    }
  }
  try {
    const header = await readText(join(root, 'Engine', 'Source', 'Runtime', 'Launch', 'Resources', 'Version.h'));
    const version = header === undefined ? undefined : parseHeader(header);
    if (version) return { status: 'found', version };
  } catch {
    readFailed = true;
  }
  return readFailed ? { status: 'read-failed' } : { status: 'metadata-unavailable' };
}

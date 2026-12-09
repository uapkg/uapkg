import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  AssetHashSchema,
  GitCommitSchema,
  GitSubdirectorySchema,
  GitUrlSchema,
  PackageNameSchema,
  type AssetHash,
} from '@uapkg/common-schema';
import type { LockDependency } from '@uapkg/package-manifest-schema';

export interface PatchBase {
  readonly name: string;
  readonly version: string;
  readonly integrity: AssetHash;
  readonly registryId?: string;
  readonly git?: { readonly url: string; readonly subdirectory?: string; readonly commit: string };
}

export interface PatchFile {
  readonly path: string;
  readonly before: AssetHash | null;
  readonly after: AssetHash | null;
  readonly binary: boolean;
  readonly body: string;
}

export function patchHash(bytes: Buffer | string): AssetHash {
  return AssetHashSchema.parse('sha256:' + createHash('sha256').update(bytes).digest('hex'));
}

export function patchBase(name: string, entry: LockDependency, registryId?: string): PatchBase {
  const common = { name, version: entry.version, integrity: entry.integrity };
  if (entry.git) {
    const { url, subdirectory, commit } = entry.git;
    return { ...common, git: { url, ...(subdirectory ? { subdirectory } : {}), commit } };
  }
  if (!registryId || !/^[0-9a-f]{64}$/.test(registryId)) throw new Error('Missing registry identity for ' + name);
  return { ...common, registryId };
}

export function assertPatchBase(actual: PatchBase, expected: PatchBase): void {
  if (
    actual.name !== expected.name ||
    actual.version !== expected.version ||
    actual.integrity !== expected.integrity ||
    actual.registryId !== expected.registryId ||
    actual.git?.url !== expected.git?.url ||
    actual.git?.subdirectory !== expected.git?.subdirectory ||
    actual.git?.commit !== expected.git?.commit
  ) {
    const describe = (base: PatchBase) => {
      const source = base.git
        ? base.git.url + (base.git.subdirectory ? ' (' + base.git.subdirectory + ')' : '') + ' at ' + base.git.commit
        : 'registry ' + base.registryId;
      return base.name + '@' + base.version + ' from ' + source + ' with ' + base.integrity;
    };
    throw new Error(
      `This patch was made for ${describe(actual)}.\nThis project uses ${describe(expected)}.\nUse a patch made for this version of ${expected.name}.`,
    );
  }
}

export function validatePatchPath(path: string): void {
  const invalidPart = path
    .split('/')
    .find(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        /[<>:"\\|?*\p{Cc}]/u.test(part) ||
        /[. ]$/.test(part) ||
        /^(?:\.git(?:~\d+)?|\.uapkg|con|prn|aux|nul|(?:com|lpt)[1-9](?:\..*)?)$/i.test(part) ||
        /^(?:con|prn|aux|nul)\./i.test(part),
    );
  if (invalidPart !== undefined) {
    const reason = invalidPart ? `The path cannot contain "${invalidPart}".` : 'Each slash must separate two names.';
    throw new Error(
      `Invalid patch path "${path}". ${reason}\nUse a relative path with forward slashes, such as "Source/Mesh.cpp".`,
    );
  }
}

/** A regular file or directory occupies a position that requires the other type. */
export class PatchPathShapeError extends Error {}

/** Refuse linked files and parents before accessing the project or plugin tree, including dangling links. */
export async function patchTreePath(root: string, relativePath: string): Promise<string> {
  validatePatchPath(relativePath);
  let current = resolve(root);
  const rootInfo = await lstat(current);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
    throw new Error('Expected an ordinary directory: ' + current);
  const parts = relativePath.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()))
        throw new Error('Patch path is linked or has an unsupported file type: ' + relativePath);
      const parent = index < parts.length - 1;
      if (parent ? info.isFile() : info.isDirectory()) {
        const occupied = parts.slice(0, index + 1).join('/');
        throw new PatchPathShapeError(
          `Patch path "${relativePath}" expects "${occupied}" to be a ${parent ? 'directory' : 'file'}.`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return current;
}

const HEADER = '# uapkg-patch-v1 ';
const FILE = '# uapkg-file ';
function patchFileHeader({ body: _body, ...metadata }: PatchFile): string {
  return FILE + JSON.stringify(metadata) + '\n';
}

/** The entry's contribution to the UTF-8 patch file, including metadata and its encoded contents. */
export function patchFileByteLength(file: PatchFile): number {
  return Buffer.byteLength(patchFileHeader(file)) + Buffer.byteLength(file.body);
}

export function serializePluginPatch(base: PatchBase, files: readonly PatchFile[]): string {
  return HEADER + JSON.stringify(base) + '\n' + files.map((file) => patchFileHeader(file) + file.body).join('');
}

export function parsePluginPatch(text: string): {
  base: PatchBase;
  files: PatchFile[];
  binaryDigests: Record<string, AssetHash>;
} {
  const end = text.indexOf('\n');
  if (!text.startsWith(HEADER) || end < 0) throw new Error('Invalid uapkg patch header.');
  const base = JSON.parse(text.slice(HEADER.length, end)) as PatchBase;
  if (
    !base ||
    !PackageNameSchema.safeParse(base.name).success ||
    typeof base.version !== 'string' ||
    !AssetHashSchema.safeParse(base.integrity).success ||
    (base.git !== undefined
      ? !base.git ||
        base.registryId !== undefined ||
        !GitUrlSchema.safeParse(base.git.url).success ||
        !GitCommitSchema.safeParse(base.git.commit).success ||
        (base.git.subdirectory !== undefined && !GitSubdirectorySchema.safeParse(base.git.subdirectory).success)
      : typeof base.registryId !== 'string' || !/^[a-f0-9]{64}$/.test(base.registryId))
  )
    throw new Error('Invalid patch base.');
  const files: PatchFile[] = [];
  const paths = new Set<string>();
  const binaryDigests: Record<string, AssetHash> = Object.create(null);
  let offset = end + 1;
  while (offset < text.length) {
    if (!text.startsWith(FILE, offset)) throw new Error('Invalid patch file header.');
    const lineEnd = text.indexOf('\n', offset);
    if (lineEnd === -1) throw new Error('Incomplete patch file metadata.');
    const file = JSON.parse(text.slice(offset + FILE.length, lineEnd)) as PatchFile;
    if (
      !file ||
      typeof file.path !== 'string' ||
      typeof file.binary !== 'boolean' ||
      file.before === file.after ||
      [file.before, file.after].some((value) => value !== null && !AssetHashSchema.safeParse(value).success)
    )
      throw new Error('Invalid patch file metadata.');
    validatePatchPath(file.path);
    const key = file.path.normalize('NFC').toLowerCase();
    if (paths.has(key)) throw new Error('Duplicate patch file: ' + file.path);
    paths.add(key);
    const next = text.indexOf('\n' + FILE, lineEnd);
    offset = next < 0 ? text.length : next + 1;
    const body = text.slice(lineEnd + 1, offset);
    if (file.binary) {
      if (file.after) {
        const bytes = Buffer.from(body.trimEnd(), 'base64');
        if (bytes.toString('base64') + '\n' !== body || patchHash(bytes) !== file.after)
          throw new Error('Binary patch payload hash or encoding is invalid: ' + file.path);
      } else if (body !== '') throw new Error('Unexpected binary deletion payload: ' + file.path);
      binaryDigests[file.path] = (file.after ?? file.before)!;
    }
    files.push({ path: file.path, before: file.before, after: file.after, binary: file.binary, body });
  }
  return { base, files, binaryDigests };
}

export async function readProjectPatch(workspace: string, relativePath: string) {
  if (!relativePath.endsWith('.patch')) throw new Error('Expected a project-relative .patch file: ' + relativePath);
  const file = await patchTreePath(workspace, relativePath);
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(
      `Patch file "${relativePath}" is missing.\nPut the patch at this path or remove its entry from patchedDependencies in uapkg.json. Then run "uapkg install".`,
    );
  }
  const text = bytes.toString('utf8');
  try {
    if (!bytes.equals(Buffer.from(text))) throw new Error('The file must use UTF-8.');
    return { text, digest: patchHash(bytes), ...parsePluginPatch(text) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot read patch file "${relativePath}". ${reason}\nUse a .patch file created by uapkg, keep its encoding and line endings, then run "uapkg install".`,
    );
  }
}

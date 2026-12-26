import { entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256, stableStringify, stateDirectoryExists } from '@uapkg/common';
import { changedPluginEntries, packageFiles, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';

export const marker = '.uapkg-generated';
const signature = (hashes: OwnedFiles) => sha256(stableStringify(hashes)) + '\n';
const hashes = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)]));

/** The portable inventory covers the same marker that protects refresh and cleanup. */
export function generatedTreeFiles(files: Record<string, string>): Record<string, string> {
  return Object.keys(files).length ? { ...files, [marker]: signature(hashes(files)) } : {};
}

// Only the generated rules plugin can own an Unreal build destination. Never
// follow a redirected build directory or extend this exception to bindings.
async function hasBuildProducts(root: string) {
  const binaries = await stateDirectoryExists(join(root, 'Binaries'), false);
  const intermediate = await stateDirectoryExists(join(root, 'Intermediate'), false);
  return binaries || intermediate;
}
const entry = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
export const rulesFile = (path: string) => !/^(?:Binaries|Intermediate)(?:\/|$)/.test(path);

export async function verifyGeneratedTree(root: string, files: Record<string, string>, rulesPlugin = false) {
  const expected = hashes(generatedTreeFiles(files));
  await stateDirectoryExists(root, false);
  const built = rulesPlugin && (await hasBuildProducts(root));
  if (rulesPlugin && !Object.keys(expected).length && (await entry(join(root, marker)))?.isFile())
    expected[marker] = sha256(signature({}));
  const conflicts = (await changedPluginEntries(root, expected, 'exact')).filter(
    (item) => !built || rulesFile(item.path),
  );
  if (conflicts.length)
    throw new Error('Missing, modified or unexpected shard binding at ' + join(root, conflicts[0]!.path));
  return Object.keys(files).length ? Object.keys(expected) : [];
}

/** Replace only complete, unchanged uapkg output trees. Never adopt an existing plugin. */
export async function planGeneratedTree(root: string, files: Record<string, string>, rulesPlugin = false) {
  const create = Object.keys(files).length > 0;
  const exists = await stateDirectoryExists(root, false);
  const built = exists && rulesPlugin && (await hasBuildProducts(root));
  const next = hashes(files);
  const expected = signature(next);
  let original: OwnedFiles | undefined;
  if (exists) {
    original = await packageFiles(root, built ? rulesFile : undefined);
    const { [marker]: saved, ...current } = original;
    if (!saved && !create) return;
    if (saved !== sha256(signature(current)))
      throw new Error('Refusing to replace unowned or modified shard files at ' + root);
    if (saved === sha256(expected)) return;
  } else if (!create) return;

  // Keep the rules plugin root and its UBT products even when removing the last shard.
  const incoming = create || built ? { ...files, [marker]: expected } : undefined;
  const identity = exists ? await entryIdentity(root) : undefined;
  if (exists && !identity) throw new Error('Shard output disappeared: ' + root);
  return { root, built, original, identity, incoming };
}

export type GeneratedTree = NonNullable<Awaited<ReturnType<typeof planGeneratedTree>>>;

export function originalMatches(plan: GeneratedTree, files: Record<string, string>) {
  return plan.original?.[marker] === sha256(signature(hashes(files)));
}

/** A journal can only describe a marked, fully owned tree. */
export function validGeneratedFiles(files: OwnedFiles) {
  const { [marker]: recorded, ...content } = files;
  return recorded === sha256(signature(content));
}

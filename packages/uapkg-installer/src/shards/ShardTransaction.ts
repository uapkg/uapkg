import { isEntryIdentity } from '#installer/core/FileIdentity.ts';
import { currentInstall } from '#installer/core/InstallContext.ts';
import { TransactionFailure, transactionStep, type TransactionOperation } from '@uapkg/diagnostics';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { projectTransactionsDirectory, sha256, stateDirectoryExists } from '@uapkg/common';
import { recoverManifestTransactions } from '@uapkg/package-manifest';
import { SHARD_RUNTIME_PATH, type Lockfile } from '@uapkg/package-manifest-schema';
import { entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import {
  changedPluginEntries,
  hashPluginFile,
  isOwnedFiles,
  type OwnedFiles,
} from '#installer/core/ManagedPluginTree.ts';
import { marker, rulesFile, validGeneratedFiles, type GeneratedTree } from '#installer/shards/GeneratedShardFiles.ts';

// No destination paths are accepted from disk. All backups stay outside Unreal discovery.
export const shardOutputPaths = {
  bindings: '.uapkg/state/shards',
  portable: '.uapkg/bindings/shards',
  runtime: SHARD_RUNTIME_PATH,
  rules: 'Plugins/uapkg/UapkgShardRules',
  views: '.uapkg/state/shard-index',
};
type Slot = keyof typeof shardOutputPaths;
type Image = { files: OwnedFiles; identities: Record<string, string> };
type Tree = { slot: Slot; builtRoot?: string; before?: Image; after?: Image };
type Journal = { version: 1; kind: 'install' | 'sync'; trees: Tree[] };
export type CommitShards = (transaction?: string) => Promise<void>;
const transaction =
  /^shards-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(\.preparing|\.finished)?$/;

function entries(files: OwnedFiles, built: boolean) {
  return built ? [...new Set(Object.keys(files).map((file) => file.split('/')[0]!))] : [''];
}

function invalidJournal(reason: string) {
  return new Error(`Invalid generated shard transaction. ${reason}. Preserve the transaction directory for recovery.`);
}

type ValidationSource = 'saved' | { workspace: string; staging: string };

function validate(journal: Journal, source: ValidationSource) {
  function invalid(field: string, entry?: string) {
    const reason = 'Invalid ' + field;
    if (source === 'saved') return invalidJournal(reason);
    const path = entry ? join(source.workspace, entry) : source.staging;
    return TransactionFailure.at(
      shardStep(source.staging, 'publish', 'validate generated shard metadata for', path),
      new Error(reason + '.'),
    );
  }
  if (
    journal?.version !== 1 ||
    !['install', 'sync'].includes(journal.kind) ||
    !Array.isArray(journal.trees) ||
    !journal.trees.length
  )
    throw invalid('journal version, kind or tree list');
  const slots = new Set<Slot>();
  for (const [index, tree] of journal.trees.entries()) {
    if (
      !tree ||
      typeof tree.slot !== 'string' ||
      !Object.hasOwn(shardOutputPaths, tree.slot) ||
      slots.has(tree.slot) ||
      (!tree.before && !tree.after)
    )
      throw invalid(`tree at index ${index}`);
    slots.add(tree.slot);
    const root = shardOutputPaths[tree.slot];
    if (
      tree.builtRoot !== undefined &&
      (tree.slot !== 'rules' || !isEntryIdentity(tree.builtRoot) || !tree.before || !tree.after)
    )
      throw invalid(tree.slot + '.builtRoot', root);
    for (const side of ['before', 'after'] as const) {
      const image = tree[side];
      if (!image) continue;
      const field = tree.slot + '.' + side;
      if (!isOwnedFiles(image.files) || !validGeneratedFiles(image.files)) throw invalid(field + '.files', root);
      if (!image.identities || typeof image.identities !== 'object' || Array.isArray(image.identities))
        throw invalid(field + '.identities', root);
      const names = entries(image.files, !!tree.builtRoot);
      if (names.length !== Object.keys(image.identities).length) throw invalid(field + '.identities count', root);
      for (const name of names) {
        if (name && ![marker, 'Source', 'UapkgShardRules.uplugin'].includes(name))
          throw invalid(field + ' entry', root);
        if (!Object.hasOwn(image.identities, name) || !isEntryIdentity(image.identities[name]))
          throw invalid(field + '.identities' + (name ? '[' + name + ']' : ''), join(root, name));
      }
    }
  }
  return journal;
}

function conflict(path: string): never {
  throw Object.assign(
    new Error(
      'Shard output changed at "' +
        path +
        '". Preserve your changes and move the conflicting entry aside before retrying.',
    ),
    { filePath: path },
  );
}

// Windows can carry the previous file's creation time to its replacement.
// A moved file must retain its volume and file ID, and pass the content check.
// Keep the full identity for directory swaps and for the built plugin root.
function matches(id: string | undefined, image: Image | undefined, name: string) {
  if (!id || !image) return false;
  const expected = image.identities[name];
  if (!expected) return false;
  if (id === expected) return true;
  return (
    process.platform === 'win32' &&
    !!name &&
    Object.hasOwn(image.files, name) &&
    id.slice(0, id.lastIndexOf(':')) === expected.slice(0, expected.lastIndexOf(':'))
  );
}

async function verifyEntry(root: string, name: string, image: Image, allowMissing = false) {
  const path = join(root, name);
  if (!matches(await entryIdentity(path), image, name)) conflict(path);
  if (name && Object.hasOwn(image.files, name)) {
    if (!(await lstat(path)).isFile() || (await hashPluginFile(path)) !== image.files[name]) conflict(path);
    return;
  }
  if (!(await lstat(path)).isDirectory()) conflict(path);
  const files = name
    ? Object.fromEntries(
        Object.entries(image.files)
          .filter(([f]) => f.startsWith(name + '/'))
          .map(([f, h]) => [f.slice(name.length + 1), h]),
      )
    : image.files;
  const change = (await changedPluginEntries(path, files, 'exact')).find(
    (entry) => !allowMissing || entry.kind !== undefined,
  );
  if (change) conflict(join(path, change.path));
}

async function verifyTree(root: string, image: Image | undefined, built: boolean) {
  if (!image) {
    if (await entryIdentity(root)) conflict(root);
    return;
  }
  if (!built) return verifyEntry(root, '', image);
  for (const path of await readdir(root)) {
    if (rulesFile(path) && !Object.hasOwn(image.identities, path)) conflict(join(root, path));
  }
  for (const name of entries(image.files, true)) await verifyEntry(root, name, image);
}

async function image(root: string, files: OwnedFiles, built: boolean): Promise<Image> {
  const identities: Record<string, string> = Object.create(null);
  for (const name of entries(files, built)) {
    const path = join(root, name);
    identities[name] = (await entryIdentity(path)) ?? conflict(path);
  }
  return { files, identities };
}

async function parents(workspace: string, root: string, create: boolean) {
  if (resolve(dirname(dirname(root))) !== resolve(workspace))
    await stateDirectoryExists(dirname(dirname(root)), create);
  await stateDirectoryExists(dirname(root), create);
}

async function prepare(workspace: string, dir: string, plan: GeneratedTree): Promise<Tree> {
  const { root, original, built, incoming, identity } = plan;
  const slot = (Object.keys(shardOutputPaths) as Slot[]).find(
    (name) => resolve(workspace, shardOutputPaths[name]) === resolve(root),
  );
  if (!slot) throw new Error('Unexpected shard output directory: ' + root);
  await parents(workspace, root, true);
  if ((await lstat(dirname(root))).dev !== (await lstat(dir)).dev)
    throw new Error('Shard output and project staging must be on the same volume: ' + root);
  if ((await entryIdentity(root)) !== identity) conflict(root);
  const before = original && (await image(root, original, built));
  const stage = join(dir, slot);
  await mkdir(stage);
  if (built) await mkdir(join(stage, 'old'));
  let after;
  if (incoming) {
    const fresh = join(stage, 'new');
    const files: OwnedFiles = Object.create(null);
    for (const [file, content] of Object.entries(incoming)) files[file] = sha256(content);
    if (!isOwnedFiles(files) || !validGeneratedFiles(files))
      throw new Error('Invalid generated shard inventory at ' + root);
    for (const [file, content] of Object.entries(incoming)) {
      const path = join(fresh, file);
      await mkdir(dirname(path), { recursive: true });
      await transactionStep(shardStep(dir, 'publish', 'stage the generated file', path), () =>
        writeFile(path, content, { flag: 'wx' }),
      );
      // Preserve incremental compilation for independently unchanged wrapper files.
      if (original && file !== marker && original[file] === files[file]) {
        const prior = await lstat(join(root, file));
        await utimes(path, prior.atime, prior.mtime);
      }
    }
    after = await image(fresh, files, built);
    await verifyTree(fresh, after, built);
  }
  return { slot, before, after, builtRoot: built ? identity : undefined };
}

async function locations(workspace: string, dir: string, tree: Tree) {
  const root = join(workspace, shardOutputPaths[tree.slot]);
  await parents(workspace, root, false);
  if (tree.builtRoot && ((await entryIdentity(root)) !== tree.builtRoot || !(await stateDirectoryExists(root, false))))
    conflict(root);
  const slot = join(dir, tree.slot);
  if (!(await stateDirectoryExists(slot, false))) conflict(slot);
  const old = join(slot, 'old'),
    fresh = join(slot, 'new');
  await stateDirectoryExists(old, false);
  await stateDirectoryExists(fresh, false);
  return { root, old, fresh };
}

async function move(dir: string, phase: 'publish' | 'rollback', operation: string, from: string, to: string) {
  await transactionStep({ ...shardStep(dir, phase, operation, to), sourcePath: from }, async () => {
    if (await entryIdentity(to)) conflict(to);
    await rename(from, to);
  });
}

async function publish(workspace: string, dir: string, tree: Tree) {
  const { root, old, fresh } = await locations(workspace, dir, tree);
  const built = !!tree.builtRoot;
  await verifyTree(root, tree.before, built);
  if (tree.before) {
    for (const entry of entries(tree.before.files, built))
      await move(dir, 'publish', 'back up generated output at', join(root, entry), join(old, entry));
    await verifyTree(old, tree.before, built);
  }
  if (tree.after) {
    for (const entry of entries(tree.after.files, built))
      await move(dir, 'publish', 'publish generated output at', join(fresh, entry), join(root, entry));
    await verifyTree(root, tree.after, built);
  }
}

// Entry identities make every rename reversible, even if the process died before
// the next instruction. Never delete, move or reclaim an edited live replacement.
async function undo(workspace: string, dir: string, tree: Tree) {
  const { root, old, fresh } = await locations(workspace, dir, tree);
  const built = !!tree.builtRoot;
  // Check saved originals before displacing a live replacement. A failed recovery
  // can also leave a replacement back in staging for a later attempt.
  if (tree.before) {
    for (const name of entries(tree.before.files, built)) {
      if (await entryIdentity(join(old, name))) await verifyEntry(old, name, tree.before);
      else if (matches(await entryIdentity(join(root, name)), tree.after, name)) conflict(join(old, name));
    }
  }
  if (tree.after) {
    for (const name of entries(tree.after.files, built).reverse()) {
      const staged = await entryIdentity(join(fresh, name));
      if (staged) await verifyEntry(fresh, name, tree.after, true);
      const live = join(root, name);
      const id = await entryIdentity(live);
      if (!id || matches(id, tree.before, name)) continue;
      if (!matches(id, tree.after, name)) {
        // An unattempted swap can have a foreign entry. Never claim it.
        if (staged && !(await entryIdentity(join(old, name)))) continue;
        conflict(live);
      }
      await verifyEntry(root, name, tree.after, true);
      await move(dir, 'rollback', 'return generated output to staging at', live, join(fresh, name));
    }
  }
  if (tree.before) {
    for (const name of entries(tree.before.files, built).reverse()) {
      const backup = join(old, name);
      if (!(await entryIdentity(backup))) continue;
      await move(dir, 'rollback', 'restore generated output at', backup, join(root, name));
    }
  }
}

function shardStep(
  journalPath: string,
  phase: TransactionOperation['phase'],
  operation: string,
  filePath: string,
): TransactionOperation {
  return { participant: 'shards', phase, operation, filePath, journalPath };
}

async function committed(dir: string) {
  const file = join(dir, 'committed');
  return transactionStep(shardStep(dir, 'commit', 'inspect the shard commit marker', file), async () => {
    if (!(await entryIdentity(file))) return false;
    const info = await lstat(file);
    if (!info.isFile() || info.size !== 0) throw new Error('Invalid shard commit marker at ' + file);
    return true;
  });
}

async function retire(dir: string) {
  const finished = dir + '.finished';
  await transactionStep(
    { ...shardStep(dir, 'cleanup', 'retire the shard journal at', finished), sourcePath: dir },
    () => rename(dir, finished),
  );
  // Cleanup after the decision is idempotent, including if an IDE holds a file open.
  await rm(finished, { recursive: true, force: true }).catch(() => {});
}

async function rollback(workspace: string, dir: string, journal: Journal) {
  for (const tree of [...journal.trees].reverse()) {
    const target = join(workspace, shardOutputPaths[tree.slot]);
    await transactionStep(shardStep(dir, 'rollback', 'restore generated output at', target), () =>
      undo(workspace, dir, tree),
    );
  }
  await retire(dir);
}

async function readJournal(dir: string) {
  const path = join(dir, 'journal.json');
  return transactionStep(shardStep(dir, 'rollback', 'read the saved shard journal at', path), async () => {
    if (!(await lstat(path)).isFile()) throw invalidJournal('Expected a regular file');
    const text = await readFile(path, 'utf8');
    let journal: Journal;
    try {
      journal = JSON.parse(text);
    } catch {
      throw invalidJournal('Invalid JSON');
    }
    return validate(journal, 'saved');
  });
}

/** Check every active journal before sync can replay even its own interrupted refresh. */
export async function assertNoShardInstall(base: string, names: string[]) {
  for (const name of names) {
    const match = transaction.exec(name);
    if (!match || match[1]) continue;
    const dir = join(base, name);
    if ((await stateDirectoryExists(dir, false)) && (await readJournal(dir)).kind === 'install')
      throw new Error('A shard installation was interrupted. Run "uapkg install" before syncing.');
  }
}

/** Resume only the uncommitted generated outputs belonging to this installation. */
export async function rollbackInstallShards(workspace: string, dir: string) {
  const journal = await readJournal(dir);
  if (journal.kind !== 'install' || (await committed(dir)))
    throw new Error('Unexpected shard transaction during installation rollback at ' + dir);
  await rollback(workspace, dir, journal);
}

/** Manifest recovery runs first. Its journal and ours share the same commit marker. */
export async function recoverShardTransactions(workspace: string, mode: 'install' | 'sync' | 'preview' = 'install') {
  const base = await projectTransactionsDirectory(workspace, false);
  if (!(await stateDirectoryExists(base, false))) return;
  for (const name of await readdir(base)) {
    const match = transaction.exec(name);
    if (!match) continue;
    if (mode === 'preview')
      throw new Error('A shard transaction is unfinished. Run "uapkg install" before retrying this preview.');
    const dir = join(base, name);
    if (!(await stateDirectoryExists(dir, false))) continue;
    if (match[1]) {
      // No pending publication can be hidden here. Retry locked cleanup on a later command.
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    const journal = await readJournal(dir);
    if (mode === 'sync' && journal.kind === 'install')
      throw new Error('A shard installation was interrupted. Run "uapkg install" before syncing.');
    // Direct installer consumers must also resolve any dependent manifest journal first.
    if (journal.kind === 'install') await recoverManifestTransactions(workspace, true);
    if (await committed(dir)) {
      for (const tree of journal.trees) {
        const { old } = await locations(workspace, dir, tree);
        if (tree.before) await verifyTree(old, tree.before, !!tree.builtRoot);
      }
      await retire(dir);
    } else await rollback(workspace, dir, journal);
  }
}

/** Fail on an inaccessible transaction directory before any plugin is activated. */
export async function preflightShardStorage(workspace: string, lock: Lockfile, vendor: boolean) {
  const hasConsumers = [lock.rootShards, ...Object.values(lock.packages).map((pkg) => pkg.shards)].some(
    (edges) => edges && Object.keys(edges).length,
  );
  const bindings = vendor ? shardOutputPaths.portable : shardOutputPaths.bindings;
  const base = await projectTransactionsDirectory(workspace, true);
  const probe = join(base, 'shards-' + randomUUID() + '.preparing');
  await mkdir(probe, { mode: 0o700 });
  try {
    const device = (await lstat(probe)).dev;
    // Runtime ownership depends on the resolved sources. IDE views are optional.
    for (const rel of [shardOutputPaths.bindings, shardOutputPaths.portable, shardOutputPaths.rules]) {
      const root = join(workspace, rel);
      await parents(workspace, root, false);
      if (
        (await stateDirectoryExists(root, false)) &&
        hasConsumers &&
        (rel === bindings || rel === shardOutputPaths.rules) &&
        !(await entryIdentity(join(root, marker)))
      )
        throw new Error('Refusing to replace unowned or modified shard files at ' + root);
      if ((await stateDirectoryExists(dirname(root), false)) && (await lstat(dirname(root))).dev !== device)
        throw new Error('Shard output and project staging must be on the same volume: ' + root);
    }
  } finally {
    await rmdir(probe);
  }
}

export async function publishGeneratedTrees(
  workspace: string,
  plans: (GeneratedTree | undefined)[],
  commit?: CommitShards,
) {
  const updates = plans.filter((plan): plan is GeneratedTree => !!plan);
  if (!updates.length) return commit?.();
  const base = await projectTransactionsDirectory(workspace, true);
  const group = commit && currentInstall(workspace);
  const id = group ? group.id.replace('install-', 'shards-') : 'shards-' + randomUUID();
  const dir = join(base, id);
  const staging = dir + '.preparing';
  const journal: Journal = { version: 1, kind: commit ? 'install' : 'sync', trees: [] };
  await transactionStep(shardStep(staging, 'publish', 'create the shard staging directory', staging), () =>
    mkdir(staging, { mode: 0o700 }),
  );
  try {
    for (const plan of updates) journal.trees.push(await prepare(workspace, staging, plan));
    validate(journal, { workspace, staging });
    const path = join(staging, 'journal.json');
    await transactionStep(shardStep(staging, 'publish', 'write the shard journal', path), () =>
      writeFile(path, JSON.stringify(journal), { flag: 'wx', mode: 0o600 }),
    );
    await transactionStep(
      { ...shardStep(staging, 'publish', 'activate the shard journal at', dir), sourcePath: staging },
      () => rename(staging, dir),
    );
  } catch (error) {
    const primary = TransactionFailure.at(shardStep(dir, 'publish', 'stage shard outputs in', staging), error);
    try {
      await rm(staging, { recursive: true, force: true });
    } catch (cleanup) {
      throw TransactionFailure.combine(
        primary,
        TransactionFailure.at(shardStep(dir, 'cleanup', 'remove staging directory', staging), cleanup),
      );
    }
    throw primary;
  }
  try {
    for (const tree of journal.trees) {
      const target = join(workspace, shardOutputPaths[tree.slot]);
      await transactionStep(shardStep(dir, 'publish', 'publish generated output at', target), () =>
        publish(workspace, dir, tree),
      );
    }
    // The manifest writer sets the decision before retiring its own journal.
    // Sync, frozen installs and unchanged locks can commit locally instead.
    await commit?.(id);
    if (!(await committed(dir))) {
      const file = join(dir, 'committed');
      await transactionStep(shardStep(dir, 'commit', 'write the shard commit marker', file), () =>
        writeFile(file, '', { flag: 'wx', mode: 0o600 }),
      );
    }
    // Copy the decision before retiring this journal. Recovery also accepts the
    // original marker if the process stops between these two writes.
    await group?.commit();
  } catch (error) {
    try {
      if (!(await committed(dir))) await rollback(workspace, dir, journal);
    } catch (recovery) {
      throw TransactionFailure.combine(
        TransactionFailure.at(shardStep(dir, 'publish', 'publish shard outputs in', workspace), error),
        TransactionFailure.at(shardStep(dir, 'rollback', 'recover the shard journal', dir), recovery),
      );
    }
    throw error;
  }
  await retire(dir);
}

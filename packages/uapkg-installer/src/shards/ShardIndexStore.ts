import { isEntryIdentity } from '#installer/core/FileIdentity.ts';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  createTemporaryDirectory,
  projectStateDirectory,
  sha256,
  stableStringify,
  stateDirectoryExists,
} from '@uapkg/common';
import pLimit from 'p-limit';
import { createDirectoryLink, directoryLinkTarget } from '#installer/core/DirectoryLink.ts';
import { entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import type { ShardIndexPlan } from '#installer/shards/ShardIndexPlan.ts';

const marker = '.uapkg-generated';
type Files = Record<string, string>;
type Group = { files: Files; target?: string };
type Link = { identity: string; target: string };
type Receipt = { directory: string; digest: string; link?: Link };

function conflict(path: string): never {
  throw new Error(
    'Preserved unowned or modified shard index entry at ' + path + '. Move it aside and run uapkg install.',
  );
}

async function identity(path: string) {
  return (await entryIdentity(path)) ?? conflict(path);
}

async function receipt<T>(file: string): Promise<T> {
  if (!(await lstat(file)).isFile()) conflict(file);
  return JSON.parse(await readFile(file, 'utf8'));
}

/** A link receipt owns only the link itself, even when its checkout is gone. */
async function checkLink(path: string, saved?: Link, finalParent?: string) {
  const id = await entryIdentity(path);
  if (!id) return false;
  if (!saved || saved.identity !== id || !(await lstat(path)).isSymbolicLink()) conflict(path);
  const target = await directoryLinkTarget(path, finalParent);
  if (relative(target, saved.target) !== '') conflict(path);
  return true;
}

async function createLink(path: string, target: string, finalParent?: string): Promise<Link> {
  if (relative(target, await realpath(target)) || !(await lstat(target)).isDirectory()) conflict(target);
  await createDirectoryLink(target, path, finalParent);
  return { identity: await identity(path), target };
}

function digest(files: Files) {
  return sha256(stableStringify(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)]))));
}

// Verify every regular file and account for extra directories. Never walk into a junction.
async function inspect(path: string, finalPath = path) {
  if (!(await stateDirectoryExists(path, false))) return;
  const saved = await receipt<Receipt>(join(path, marker));
  if (saved.directory !== (await identity(path))) conflict(path);
  const files: Files = Object.create(null);
  async function visit(dir: string, prefix: string) {
    const children = await readdir(dir, { withFileTypes: true });
    if (!children.length) conflict(dir);
    for (const entry of children) {
      const key = prefix + entry.name;
      if (key === marker || (key === 's' && saved.link)) continue;
      const file = join(dir, entry.name);
      if (entry.isSymbolicLink()) conflict(file);
      if (entry.isDirectory()) await visit(file, key + '/');
      else if (entry.isFile()) files[key] = await readFile(file, 'utf8');
      else conflict(file);
    }
  }
  await visit(path, '');
  if (digest(files) !== saved.digest) conflict(path);
  const linked = saved.link && (await checkLink(join(path, 's'), saved.link, finalPath));
  return { saved, linked };
}

/** Prepare each module or alias independently. A no-op install leaves Rider's open files alone. */
async function updateGroup(state: string, path: string, old: Receipt | undefined, next: Group | undefined) {
  const stage = await createTemporaryDirectory(join(state, '.index-'));
  const fresh = join(stage, 'new');
  const previous = join(stage, 'previous');
  try {
    if (next) {
      await mkdir(fresh);
      for (const [key, text] of Object.entries(next.files)) {
        const file = join(fresh, key);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text, { flag: 'wx' });
      }
      const saved: Receipt = { directory: await identity(fresh), digest: digest(next.files) };
      if (next.target) saved.link = await createLink(join(fresh, 's'), next.target, path);
      await writeFile(join(fresh, marker), stableStringify(saved), { flag: 'wx' });
    }
    if (relative(dirname(path), await realpath(dirname(path)))) conflict(path);
    if (old) await rename(path, previous);
    let removeLink = false;
    try {
      // Revalidate after moving so a concurrent edit or replacement is restored in place.
      if (old) {
        const found = await inspect(previous, path);
        if (!found || stableStringify(found.saved) !== stableStringify(old)) conflict(path);
        removeLink = !!found.linked;
      }
      if (await entryIdentity(path)) conflict(path);
      if (next) await rename(fresh, path);
    } catch (error) {
      if (old && !(await entryIdentity(path))) await rename(previous, path);
      throw error;
    }
    if (removeLink) await unlink(join(previous, 's'));
    if (old) await rm(previous, { recursive: true });
  } finally {
    // Only clean our own staging output. Preserve a displaced tree if revalidation failed.
    const link = join(fresh, 's');
    if (await entryIdentity(link)) await unlink(link);
    await rm(fresh, { recursive: true, force: true });
    await rmdir(stage).catch(() => {});
  }
}

async function parallel<T>(items: T[], work: (item: T) => Promise<void>) {
  const limit = pLimit(8);
  const done = await Promise.allSettled(items.map((item) => limit(() => work(item))));
  for (const result of done) if (result.status === 'rejected') throw result.reason;
}

async function planGroups(state: string, parent: string, pattern: RegExp, groups: Record<string, Group>) {
  const existing = await stateDirectoryExists(parent, false);
  const names = new Set(existing ? await readdir(parent) : []);
  if (existing) {
    if (!names.delete(marker) || (await receipt<string>(join(parent, marker))) !== (await identity(parent)))
      conflict(parent);
  }
  const keys = [...new Set([...names, ...Object.keys(groups)])];
  const changes: Array<() => Promise<void>> = [];
  await parallel(keys, async (key) => {
    const path = join(parent, key);
    if (!pattern.test(key)) conflict(path);
    const old = await inspect(path);
    const next = groups[key];
    if (
      old &&
      next &&
      old.saved.digest === digest(next.files) &&
      old.saved.link?.target === next.target &&
      (!next.target || old.linked)
    )
      return;
    changes.push(() => updateGroup(state, path, old?.saved, next));
  });
  return async () => {
    if (!existing && !keys.length) return;
    if (!existing) {
      await mkdir(parent);
      await writeFile(join(parent, marker), JSON.stringify(await identity(parent)), { flag: 'wx' });
    }
    if ((await receipt<string>(join(parent, marker))) !== (await identity(parent))) conflict(parent);
    await parallel(changes, (run) => run());
    if (!Object.keys(groups).length) {
      await unlink(join(parent, marker));
      await rmdir(parent);
    }
  };
}

/** Source/UapkgIndex can outlive the entire state tree. Only the direct reserved
 * target qualifies, even if dangling. Never inspect a redirected Source directory. */
async function recoveryCandidate(path: string, modules: string): Promise<Link | undefined> {
  try {
    if (!(await lstat(dirname(path))).isDirectory()) return;
    const id = await entryIdentity(path);
    if (id && (await lstat(path)).isSymbolicLink() && !relative(await directoryLinkTarget(path), modules))
      return { identity: id, target: modules };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

const indexEntry = /^(?:[a-f0-9]+|imports)$/;

export async function canRecoverShardIndex(workspace: string) {
  try {
    const root = await realpath(workspace);
    const state = await projectStateDirectory(root, 'read');
    const modules = join(state, 'UapkgIndex');
    if (await entryIdentity(join(state, 'shard-index-link.json'))) return false;
    if (!(await recoveryCandidate(join(root, 'Source/UapkgIndex'), modules))) return false;
    // Plan without applying. An untrusted generated tree disqualifies the link.
    await planGroups(state, join(state, 'i'), indexEntry, {});
    await planGroups(state, modules, /^UapkgIndex_[a-f0-9_]+$/, {});
    return true;
  } catch {
    // Indexing is optional and cannot block an otherwise valid preview.
    return false;
  }
}

export async function reconcileShardIndex(workspace: string, plan?: ShardIndexPlan) {
  const root = await realpath(workspace);
  const state = await projectStateDirectory(root, 'read');
  const aliases = join(state, 'i');
  const modules = join(state, 'UapkgIndex');
  const source = join(root, 'Source');
  const path = join(source, 'UapkgIndex');
  const file = join(state, 'shard-index-link.json');
  const receiptId = await entryIdentity(file);
  const saved = receiptId ? await receipt<Link>(file) : await recoveryCandidate(path, modules);
  // A moved project can still have an absolute link to its old state directory.
  if (
    receiptId &&
    (!isEntryIdentity(saved?.identity) ||
      typeof saved.target !== 'string' ||
      !isAbsolute(saved.target) ||
      !saved.target.endsWith(join('/.uapkg/state/UapkgIndex')))
  )
    conflict(file);
  if (!plan && !saved && !(await entryIdentity(aliases)) && !(await entryIdentity(modules))) return;
  const linked = (await stateDirectoryExists(source, false)) && (await checkLink(path, saved));
  const detach = async () => {
    if (!saved) return;
    if ((await entryIdentity(file)) !== receiptId) conflict(file);
    if ((await stateDirectoryExists(source, false)) && (await checkLink(path, saved))) await unlink(path);
    if (receiptId) await unlink(file);
  };
  try {
    const entries = Object.fromEntries(Object.entries(plan?.modules ?? {}).map(([name, files]) => [name, { files }]));
    const groups: Record<string, Group> = { ...plan?.aliases };
    if (plan?.imports) groups.imports = { files: plan.imports };
    const headers = await planGroups(state, aliases, indexEntry, groups);
    const wrappers = await planGroups(state, modules, /^UapkgIndex_[a-f0-9_]+$/, entries);
    if (!plan || !linked || saved?.target !== modules) await detach();
    await headers();
    await wrappers();
    if (!plan) return;
    if (linked && saved?.target === modules) {
      if (!(await stateDirectoryExists(source, false)) || !(await checkLink(path, saved))) conflict(path);
      if (!receiptId) await writeFile(file, stableStringify(saved), { flag: 'wx' });
      return;
    }
    await stateDirectoryExists(source, true);
    const created = await createLink(path, modules);
    try {
      await writeFile(file, stableStringify(created), { flag: 'wx' });
    } catch (error) {
      if (await checkLink(path, created)) await unlink(path);
      throw error;
    }
  } catch (error) {
    // Never expose partially written or untrusted rules through a previously managed link.
    if (linked && (await entryIdentity(file))) await detach();
    throw error;
  }
}

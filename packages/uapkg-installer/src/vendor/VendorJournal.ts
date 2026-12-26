import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectTransactionsDirectory, sha256, stableStringify, stateDirectoryExists } from '@uapkg/common';
import { ManifestInstallWriter, type VendorJournalEdit } from '@uapkg/package-manifest';
import type { Lockfile } from '@uapkg/package-manifest-schema';
import { isNewGeneratedFile } from '#installer/patch/CapturePluginPatch.ts';
import { isOwnedFiles } from '#installer/core/ManagedPluginTree.ts';

export const snapshotPath = '.uapkg/vendor.json';
export const digest = (value: unknown) => sha256(stableStringify(value));
const journalName = /^vendor-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.json$/;
const pendingMessage = 'Vendor inventory finalization is pending. Run "uapkg install" to complete it.';
type Stamp = { id: string; hash: string };
type Intent = {
  version: 1;
  operation: 'publish' | 'remove';
  phase: 'install' | 'patch' | 'pin' | 'ready';
  pinBase?: { lock: string; checksum: string; generated: string[] };
  previous: Stamp | null;
  project: string;
  lock: string;
  next?: string | null;
  staged?: string;
};
type Journal = { id: string; data: Intent; text: string };

function edit(id: string, data: Intent, expected: string | null): VendorJournalEdit {
  return { name: `.uapkg/state/transactions/vendor-${id}.json`, contents: stableStringify(data, 2) + '\n', expected };
}

function conflict(path: string): never {
  throw new Error(
    'Vendor file changed at "' +
      path +
      '". Preserve your edits and move the conflicting file aside before running "uapkg install".',
  );
}

async function file(path: string) {
  const info = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return;
  if (!info.isFile()) throw new Error('Expected a regular file at ' + path);
  // The creation time of a file moved onto an existing name can change on Windows.
  const id = info.dev + ':' + info.ino;
  const bytes = await readFile(path);
  const after = await lstat(path, { bigint: true });
  if (!after.isFile() || after.dev !== info.dev || after.ino !== info.ino) conflict(path);
  return { text: bytes.toString('utf8'), stamp: { id, hash: sha256(bytes) } };
}

export async function regularFile(path: string) {
  const found = await file(path);
  if (!found) throw new Error('Missing file at ' + path);
  return found.text;
}

/** Inventory hashes describe a checkout. They do not grant ownership of installed sources. */
export async function previousInventory(root: string) {
  if (!(await stateDirectoryExists(join(root, '.uapkg'), false))) return;
  const found = await file(join(root, snapshotPath));
  if (!found) return;
  const invalid =
    'Unrecognized or modified .uapkg/vendor.json. Restore it or move it aside before running uapkg install.';
  let parsed;
  try {
    parsed = JSON.parse(found.text) ?? {};
  } catch {
    throw new Error(invalid);
  }
  const { checksum, ...data } = parsed;
  if (
    data.format !== 1 ||
    !hash(data.project) ||
    !hash(data.lock) ||
    !isOwnedFiles(data.files) ||
    digest(data) !== checksum
  )
    throw new Error(invalid);
  return { ...found, files: data.files, checksum, project: data.project, lock: data.lock };
}

const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const identity = (value: unknown) => typeof value === 'string' && /^\d+:\d+$/.test(value);

export async function pendingVendor(root: string): Promise<Journal | undefined> {
  const base = await projectTransactionsDirectory(root, false);
  if (!(await stateDirectoryExists(base, false))) return;
  const names = (await readdir(base)).filter((name) => journalName.test(name));
  if (!names.length) return;
  if (names.length !== 1) throw new Error('Multiple pending vendor transactions. Preserve ' + base + ' for recovery.');
  const name = names[0]!;
  const text = await regularFile(join(base, name));
  let data: Intent;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Invalid vendor transaction at ' + join(base, name));
  }
  if (
    data?.version !== 1 ||
    !['publish', 'remove'].includes(data.operation) ||
    !['install', 'patch', 'pin', 'ready'].includes(data.phase) ||
    (data.phase === 'pin' && !data.pinBase) ||
    (data.pinBase !== undefined &&
      (!['pin', 'ready'].includes(data.phase) ||
        data.operation !== 'publish' ||
        !data.previous ||
        !hash(data.pinBase?.lock) ||
        !hash(data.pinBase.checksum) ||
        !Array.isArray(data.pinBase.generated) ||
        !data.pinBase.generated.every((key) => typeof key === 'string'))) ||
    !hash(data.project) ||
    !hash(data.lock) ||
    (data.previous !== null && (!identity(data.previous?.id) || !hash(data.previous?.hash))) ||
    (data.phase === 'ready'
      ? data.operation === 'remove'
        ? data.next !== null
        : !hash(data.next)
      : data.next !== undefined) ||
    (data.staged !== undefined && (data.phase !== 'ready' || !data.next || !identity(data.staged)))
  )
    throw new Error('Invalid vendor transaction at ' + join(base, name));
  return { id: journalName.exec(name)![1]!, data, text };
}

export async function assertVendorComplete(root: string) {
  if (await pendingVendor(root)) throw new Error(pendingMessage);
}

function same(a: Stamp | null, b: Stamp | null) {
  return a?.id === b?.id && a?.hash === b?.hash;
}

/** Only an explicit install can resume incomplete lifecycle work. */
export async function planVendor(
  root: string,
  enabled: boolean,
  project: string,
  phase: 'install' | 'patch' | 'pin' = 'install',
) {
  const pending = await pendingVendor(root);
  const inventory = await previousInventory(root);
  const previous = inventory?.stamp ?? null;
  if (phase === 'pin' && !inventory) throw new Error('Missing .uapkg/vendor.json. Run uapkg install.');
  // A portable checkout has no receipts. Keep the checksum and the exceptions
  // to the generated-file filter so a missing inventory can be reconstructed
  // and compared to the verified original even after a conflict is moved aside.
  const pinBase =
    phase === 'pin' && inventory
      ? {
          lock: inventory.lock,
          checksum: inventory.checksum,
          generated: Object.keys(inventory.files).filter((key) => isNewGeneratedFile(key, false)),
        }
      : undefined;
  if (!enabled && !previous && !pending) return;
  if (pending && (phase !== 'install' || pending.data.phase !== 'install')) throw new Error(pendingMessage);
  if (pending && previous && !same(previous, pending.data.previous)) conflict(join(root, snapshotPath));
  const base = await projectTransactionsDirectory(root, true);
  await access(base, constants.W_OK);
  await access(join(root, '.uapkg'), constants.W_OK);
  const id = pending?.id ?? randomUUID();
  // This entry is published by the project-file writer, under the same commit
  // decision as the final lock (including any ignored patch pins) and shards.
  return (lock: Lockfile) =>
    edit(
      id,
      {
        version: 1,
        operation: enabled ? 'publish' : 'remove',
        phase,
        pinBase,
        previous,
        project,
        lock: digest(lock),
      },
      pending?.text ?? null,
    );
}

export function updateVendorPin(pending: Journal, before: Lockfile, after: Lockfile) {
  if (pending.data.phase !== 'install' || pending.data.lock !== digest(before)) throw new Error(pendingMessage);
  return edit(pending.id, { ...pending.data, lock: digest(after) }, pending.text);
}

async function save(root: string, current: Journal, data: Intent) {
  const update = edit(current.id, data, current.text);
  const result = await new ManifestInstallWriter().write(root, [update]);
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
  return { id: current.id, data, text: update.contents };
}

async function checkJournal(root: string, expected: Journal) {
  const actual = await pendingVendor(root);
  if (actual?.id !== expected.id || actual.text !== expected.text)
    throw new Error('Vendor transaction changed during publication.');
}

/** A rejected edit on an otherwise unchanged installation has no inventory
 * change to publish. Leave the old snapshot intact so patch update can run. */
export async function releaseUnchangedInstall(root: string, journal: Journal) {
  const plan = journal.data;
  if (plan.phase !== 'install' || plan.operation !== 'publish') return false;
  const previous = await previousInventory(root);
  if (!previous || previous.project !== plan.project || previous.lock !== plan.lock) return false;
  if (!same(previous.stamp, plan.previous)) conflict(join(root, snapshotPath));
  await checkJournal(root, journal);
  await unlink(join(root, edit(journal.id, plan, null).name));
  return true;
}

/** Never use a path supplied by a journal. The nonce comes only from a validated filename. */
export async function finalizeInventory(root: string, project: string, lock: string, text: string | null) {
  let journal = await pendingVendor(root);
  const operation = text === null ? 'remove' : 'publish';
  const path = join(root, snapshotPath);
  const current = (await previousInventory(root))?.stamp ?? null;
  const next = text === null ? null : sha256(text);
  if (!journal) {
    // Direct installer API callers can publish an already installed graph.
    if ((current?.hash ?? null) === next) return;
    const id = randomUUID();
    const data: Intent = { version: 1, phase: 'ready', operation, previous: current, project, lock, next };
    const change = edit(id, data, null);
    const result = await new ManifestInstallWriter().write(root, [change]);
    if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
    journal = { id, data, text: change.contents };
  }
  const plan = journal.data;
  if (
    operation !== plan.operation ||
    project !== plan.project ||
    lock !== plan.lock ||
    (plan.phase === 'ready' && plan.next !== next)
  )
    throw new Error(
      'The project or lock changed during vendor finalization. Restore the expected inputs and retry installation.',
    );
  const tmp = path + '.' + journal.id;
  const done =
    plan.phase === 'ready' &&
    (next === null ? !current : current?.hash === next && current.id === (plan.staged ?? plan.previous?.id));
  if (current && !same(current, plan.previous) && !done) conflict(path);
  if (plan.phase !== 'ready') journal = await save(root, journal, { ...plan, phase: 'ready', next });
  const checkCurrent = async () => {
    await checkJournal(root, journal!);
    if (!same((await previousInventory(root))?.stamp ?? null, current)) conflict(path);
  };
  if (!done && text !== null && current?.hash !== next) {
    let staged = await file(tmp);
    if (!staged) {
      if (journal.data.staged) journal = await save(root, journal, { ...journal.data, staged: undefined });
      await writeFile(tmp, text, { flag: 'wx' });
      staged = await file(tmp);
    }
    if (!staged || staged.stamp.hash !== next || (journal.data.staged && journal.data.staged !== staged.stamp.id))
      conflict(tmp);
    if (!journal.data.staged) journal = await save(root, journal, { ...journal.data, staged: staged.stamp.id });
    await checkCurrent();
    if (!same((await file(tmp))?.stamp ?? null, staged.stamp)) conflict(tmp);
    await rename(tmp, path);
  } else if (!done && text === null && current) {
    await checkCurrent();
    await unlink(path);
  }
  await checkJournal(root, journal);
  const actual = (await previousInventory(root))?.stamp ?? null;
  if (next === null ? !!actual : actual?.hash !== next || actual.id !== (journal.data.staged ?? current?.id))
    conflict(path);
  await unlink(join(root, edit(journal.id, journal.data, null).name));
}

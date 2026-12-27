import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { installedReceiptPath, projectTransactionsDirectory, stateDirectoryExists } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import {
  DiagnosticBag,
  TransactionFailure,
  transactionStep,
  type Result,
  type TransactionOperation,
} from '@uapkg/diagnostics';
import { patchHash, patchTreePath, validatePatchPath } from '#package-manifest/patch/PluginPatch.ts';

export interface VendorJournalEdit {
  readonly name: `.uapkg/state/transactions/vendor-${string}.json`;
  readonly contents: string;
  readonly expected: string | null;
}
interface InstallFile {
  readonly name: 'uapkg.json' | 'uapkg.lock' | `${string}/uapkg.json`;
  readonly contents: string;
  readonly expected?: string | null;
}
interface CaptureFile {
  readonly name: string;
  readonly contents: string | null;
  readonly expected: string | null;
}
interface Entry {
  name: string;
  before: string | null;
  after: string | null;
  link: string | null;
}
interface Journal {
  version: 1;
  entries: Entry[];
  shards?: string;
  receipt?: { name: string; before: string | null };
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const generatedName = new RegExp('^(?:shards|install)-' + uuid + '$');
const transactionName = new RegExp('^manifest-' + uuid + '(\\.preparing|\\.finished)?$');
const claimName = new RegExp('^manifest-claim-([1-9][0-9]*)-' + uuid + '$');
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
function manifestStep(
  journalPath: string,
  phase: TransactionOperation['phase'],
  operation: string,
  filePath: string,
): TransactionOperation {
  return { participant: 'manifest', phase, operation, filePath, journalPath };
}
const digest = (bytes: Buffer | null) => (bytes === null ? null : patchHash(bytes));
const validDigest = (hash: unknown) =>
  hash === null || (typeof hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(hash));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function stat(path: string) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

async function regular(path: string): Promise<Buffer | null> {
  const info = await stat(path);
  if (!info) return null;
  if (!info.isFile()) throw new Error('Expected a regular file at ' + path);
  const reader = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await reader.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino)
      throw new Error('The file changed while uapkg was opening ' + path);
    return await reader.readFile();
  } finally {
    await reader.close();
  }
}

const vendorJournal = new RegExp('^\\.uapkg/state/transactions/vendor-' + uuid + '\\.json$');
const ledger = '.uapkg/integration-ownership.json';
function validateName(name: string) {
  if (name !== ledger && !vendorJournal.test(name)) validatePatchPath(name);
}

function readJournal(raw: Buffer | null): Journal {
  const value: unknown = raw && JSON.parse(raw.toString('utf8'));
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.entries) || !value.entries.length)
    throw new Error('Invalid manifest transaction journal.');
  if (
    value.shards !== undefined &&
    (typeof value.shards !== 'string' || !generatedName.test(value.shards) || value.receipt !== undefined)
  )
    throw new Error('Invalid shard transaction reference.');
  const paths = new Set<string>();
  for (const entry of value.entries) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== 'string' ||
      !validDigest(entry.before) ||
      !validDigest(entry.after) ||
      !validDigest(entry.link) ||
      (entry.link !== null && entry.name !== 'uapkg.json' && entry.name !== 'uapkg.lock')
    )
      throw new Error('Invalid manifest transaction entry.');
    validateName(entry.name);
    const key = entry.name.normalize('NFC').toLowerCase();
    if (paths.has(key)) throw new Error('Duplicate manifest transaction target: ' + entry.name);
    paths.add(key);
  }
  if (
    value.receipt !== undefined &&
    (!isRecord(value.receipt) ||
      !PackageNameSchema.safeParse(value.receipt.name).success ||
      !validDigest(value.receipt.before))
  )
    throw new Error('Invalid manifest transaction receipt.');
  return value as unknown as Journal;
}

/** Only ordinary manifest/lock writes follow an existing file link. Bind recovery to its original destination. */
async function targetPath(workspace: string, name: string, link: string | null) {
  if (link !== null) {
    const path = join(workspace, name);
    if ((await stat(path))?.isSymbolicLink()) {
      const destination = await fs.realpath(path);
      if (patchHash(destination) === link && (await stat(destination))?.isFile()) return destination;
    }
    throw new Error('The project file link changed at ' + path + '. Restore its original destination and retry.');
  }
  if (vendorJournal.test(name)) {
    await projectTransactionsDirectory(workspace, false);
    return join(workspace, name);
  }
  if (name === ledger) {
    await stateDirectoryExists(join(workspace, '.uapkg'), false);
    return join(workspace, name);
  }
  return patchTreePath(workspace, name);
}

async function receiptBytes(workspace: string, name: string) {
  const path = installedReceiptPath(workspace, PackageNameSchema.parse(name));
  await stateDirectoryExists(dirname(path), false);
  return regular(path);
}

async function withClaim<T>(directory: string, use: () => Promise<T>): Promise<T> {
  // Every contender publishes a unique claim before checking peers. Reclaiming a dead owner's name
  // cannot unlink a new owner's lock. A CLI invocation also holds its outer workspace command lock.
  const own = 'manifest-claim-' + process.pid + '-' + randomUUID();
  const claim = join(directory, own);
  await transactionStep(manifestStep(directory, 'publish', 'claim the manifest transaction', claim), () =>
    fs.writeFile(claim, '', { flag: 'wx', mode: 0o600 }),
  );
  let result: { value: T } | { failure: TransactionFailure };
  try {
    for (const other of await fs.readdir(directory)) {
      const match = claimName.exec(other);
      if (!match || other === own) continue;
      try {
        process.kill(Number(match[1]), 0);
      } catch (error) {
        if (codeOf(error) !== 'ESRCH') throw error;
        await fs.rm(join(directory, other), { force: true });
        continue;
      }
      throw new Error('Another manifest transaction is in progress. Retry after it finishes.');
    }
    result = { value: await use() };
  } catch (error) {
    result = {
      failure: TransactionFailure.at(manifestStep(directory, 'publish', 'update project files in', directory), error),
    };
  }
  try {
    await fs.unlink(claim);
  } catch (error) {
    const cleanup = TransactionFailure.at(
      manifestStep(directory, 'cleanup', 'release the manifest claim', claim),
      error,
    );
    throw 'failure' in result ? TransactionFailure.combine(result.failure, cleanup) : cleanup;
  }
  if ('failure' in result) throw result.failure;
  return result.value;
}

async function retire(directory: string) {
  const finished = directory + '.finished';
  await transactionStep(
    { ...manifestStep(directory, 'cleanup', 'retire the manifest journal at', finished), sourcePath: directory },
    () => fs.rename(directory, finished),
  );
  // Once renamed, cleanup is safe to retry without replaying the transaction.
  await fs.rm(finished, { recursive: true, force: true }).catch(() => {});
}

function adjacentFile(directory: string, target: string, slot: string) {
  return join(dirname(target), '.uapkg-' + basename(directory) + '-' + slot);
}

async function mark(directory: string, name: string) {
  // All facts are encoded in the name, so an interrupted write cannot leave half a record.
  const path = join(directory, name);
  try {
    await fs.writeFile(path, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (codeOf(error) === 'EEXIST' && (await marked(directory, name))) return;
    // The shared commit marker belongs to the installation decision.
    if (name === 'committed') throw error;
    throw TransactionFailure.at(
      manifestStep(
        directory,
        name.includes('.previous') ? 'rollback' : 'publish',
        'write the manifest transaction marker',
        path,
      ),
      error,
    );
  }
}

async function stageFile(staging: string, name: string, contents: Buffer, mode?: number) {
  const path = join(staging, name);
  await transactionStep(manifestStep(staging, 'publish', 'stage the manifest transaction file', path), () =>
    fs.writeFile(path, contents, { flag: 'wx', mode }),
  );
}

async function marked(directory: string, name: string) {
  const path = join(directory, name);
  const contents = await regular(path);
  if (contents?.length) throw new Error('Invalid transaction marker: ' + path);
  return contents !== null;
}

function identity(info: { dev: bigint; ino: bigint }) {
  return info.dev + '-' + info.ino;
}

const unsupportedLink = (error: unknown) => ['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(codeOf(error) ?? '');

async function createLink(directory: string, source: string, target: string, slot: string) {
  await mark(directory, slot + '.source-' + identity(await fs.lstat(source, { bigint: true })));
  await fs.link(source, target);
}

async function removeReservation(directory: string, target: string, slot: string) {
  const info = await stat(target);
  if (info?.isFile() && info.size === 0) {
    const id = identity(await fs.lstat(target, { bigint: true }));
    if (await marked(directory, slot + '.reservation-' + id)) await fs.unlink(target);
    else if ((await marked(directory, slot + '.reserving')) && !(await marked(directory, slot + '.source-' + id)))
      throw new Error('Cannot identify the empty file at ' + target + '. Move it aside and retry.');
  }
}

async function publishReserved(directory: string, source: string, target: string, slot: string, mode: number) {
  // FAT and some network filesystems have no hard links. Reserve the name exclusively and
  // record its inode before replacing it. A crash can leave an empty reservation, never torn bytes.
  await mark(directory, slot + '.reserving');
  const reserved = await fs.open(target, 'wx', mode);
  let id: string;
  try {
    id = identity(await reserved.stat({ bigint: true }));
    await mark(directory, slot + '.reservation-' + id);
  } finally {
    await reserved.close();
  }
  const current = await fs.lstat(target, { bigint: true });
  if (current.size !== 0n || identity(current) !== id) throw new Error('The reserved file changed: ' + target);
  await fs.rename(source, target);
}

/** Publish complete bytes atomically. New files always claim their destination exclusively. */
async function publish(directory: string, target: string, slot: string, hash: string, before: string | null) {
  const source = join(directory, slot);
  const bytes = await regular(source);
  if (bytes === null || digest(bytes) !== hash) throw new Error('The saved transaction file changed: ' + source);
  const mode = (await fs.lstat(source)).mode & 0o777;
  try {
    if (before === null) await createLink(directory, source, target, slot);
    else {
      if (digest(await regular(target)) !== before) throw new Error('The file changed during publication: ' + target);
      await fs.rename(source, target);
    }
    return;
  } catch (error) {
    if (before === null && unsupportedLink(error)) {
      // On the same volume, the central image is already ready to rename over an exclusive reservation.
      try {
        await publishReserved(directory, source, target, slot, mode);
        return;
      } catch (renameError) {
        if (codeOf(renameError) !== 'EXDEV') throw renameError;
        await removeReservation(directory, target, slot);
      }
    } else if (codeOf(error) !== 'EXDEV') throw error;
  }

  // A mount point or a linked manifest may put the destination on another volume.
  const adjacent = adjacentFile(directory, target, slot);
  const copy = await fs.open(adjacent, 'wx', mode);
  try {
    await mark(directory, slot + '.copy-' + identity(await copy.stat({ bigint: true })));
    await copy.writeFile(bytes);
    await copy.chmod(mode);
  } finally {
    await copy.close();
  }
  try {
    if (before === null) {
      try {
        await createLink(directory, adjacent, target, slot);
        return;
      } catch (error) {
        if (!unsupportedLink(error)) throw error;
      }
      await publishReserved(directory, adjacent, target, slot, mode);
      return;
    } else if (digest(await regular(target)) !== before) {
      throw new Error('The file changed during publication: ' + target);
    }
    await fs.rename(adjacent, target);
  } finally {
    await cleanAdjacent(directory, target, slot);
  }
}

async function cleanAdjacent(directory: string, target: string, slot: string) {
  const path = adjacentFile(directory, target, slot);
  if (!(await stat(path))) return;
  const info = await fs.lstat(path, { bigint: true });
  if (!info.isFile() || !(await marked(directory, slot + '.copy-' + identity(info))))
    throw new Error('The temporary file could not be verified. Review ' + path + ' before retrying.');
  const candidate = await regular(path);
  const source = await regular(join(directory, slot));
  if (
    !candidate ||
    !source ||
    candidate.length > source.length ||
    !candidate.equals(source.subarray(0, candidate.length))
  )
    throw new Error('The temporary file changed. Review ' + path + ' before retrying.');
  await fs.unlink(path);
}

async function undo(workspace: string, directory: string, journal: Journal) {
  const restore = [];
  // Check every affected destination and backup before restoring any of them.
  for (const [i, entry] of journal.entries.entries()) {
    let target = join(workspace, entry.name);
    try {
      if (!(await marked(directory, i + '.started')) || (await marked(directory, i + '.occupied'))) continue;
      target = await targetPath(workspace, entry.name, entry.link);
      for (const slot of [i + '.pending', i + '.previous']) {
        await cleanAdjacent(directory, target, slot);
        await removeReservation(directory, target, slot);
      }
      const current = digest(await regular(target));
      if (current === entry.before) continue;
      // An exclusive create can lose to an unrelated writer, even one writing the very same bytes.
      if (entry.before === null && current !== null) {
        const id = identity(await fs.lstat(target, { bigint: true }));
        if (!(await marked(directory, i + '.pending.source-' + id))) {
          if (!(await marked(directory, i + '.applied'))) continue;
          throw new Error(
            'Another file replaced ' + target + '. Review the saved files in ' + directory + ' before retrying.',
          );
        }
      }
      if (current !== entry.after)
        throw new Error(
          'The file changed after the transaction began: ' +
            target +
            '. Keep your edits and review the saved files in ' +
            directory +
            ' before retrying.',
        );
      if (entry.before !== null && digest(await regular(join(directory, i + '.previous'))) !== entry.before)
        throw new Error('The original file could not be verified for ' + target + '. Review ' + directory + '.');
      restore.push({ i, entry, target });
    } catch (cause) {
      throw TransactionFailure.at(
        manifestStep(directory, 'rollback', 'verify the project file before restoring', target),
        cause,
      );
    }
  }
  for (const { i, entry, target } of restore.reverse()) {
    const step = manifestStep(
      directory,
      'rollback',
      entry.before === null ? 'remove the new file' : 'restore the project file',
      target,
    );
    if (entry.before !== null) step.sourcePath = join(directory, i + '.previous');
    await transactionStep(step, async () => {
      if (
        (await targetPath(workspace, entry.name, entry.link)) !== target ||
        digest(await regular(target)) !== entry.after
      )
        throw new Error('The file changed during recovery: ' + target);
      if (entry.before === null) await fs.unlink(target);
      else await publish(directory, target, i + '.previous', entry.before, entry.after);
    });
  }
}

async function recoverJournal(workspace: string, directory: string, journal: Journal) {
  // Both journals use one decision. A crash after this marker must keep both new generations.
  if (journal.shards) {
    const outputs = join(dirname(directory), journal.shards);
    const decided = await transactionStep(
      manifestStep(directory, 'rollback', 'inspect the commit marker', join(outputs, 'committed')),
      async () => (await stateDirectoryExists(outputs, false)) && (await marked(outputs, 'committed')),
    );
    if (decided) {
      await retire(directory);
      return;
    }
  }
  if (journal.receipt && (await marked(directory, 'finalizing'))) {
    const receipt = await receiptBytes(workspace, journal.receipt.name);
    if (receipt !== null && digest(receipt) !== journal.receipt.before) {
      const saved: unknown = JSON.parse(receipt.toString('utf8'));
      if (!isRecord(saved) || saved.packageName !== journal.receipt.name)
        throw new Error('The installed receipt changed unexpectedly for ' + journal.receipt.name);
      await retire(directory);
      return;
    }
  }
  await undo(workspace, directory, journal);
  await retire(directory);
}

async function recover(workspace: string, base: string) {
  for (const name of (await fs.readdir(base)).sort()) {
    const match = transactionName.exec(name);
    if (!match) continue;
    const directory = join(base, name);
    await stateDirectoryExists(directory, false);
    // These directories either never published anything or have already committed/rolled back.
    if (match[1]) {
      await fs.rm(directory, { recursive: true });
      continue;
    }
    const path = join(directory, 'journal.json');
    await transactionStep(manifestStep(directory, 'rollback', 'recover the manifest journal', path), async () => {
      const journal = readJournal(await regular(path));
      await recoverJournal(workspace, directory, journal);
    });
  }
}

async function pendingManifestDirectory(workspace: string, includeFinished: boolean) {
  const base = await projectTransactionsDirectory(workspace, false);
  if (!(await stateDirectoryExists(base, false))) return;
  for (const name of await fs.readdir(base)) {
    if (claimName.test(name) || (transactionName.test(name) && (includeFinished || !name.endsWith('.finished'))))
      return base;
  }
}

/** A published lockfile is provisional until the manifest writer retires its journal. */
export async function assertManifestSettled(workspace: string): Promise<void> {
  if (await pendingManifestDirectory(workspace, false))
    throw new Error('A manifest transaction is unfinished. Run "uapkg install" to finish recovery.');
}

/** Call before taking a project snapshot. Read-only previews report interrupted writes without recovering them. */
export async function recoverManifestTransactions(workspace: string, preview = false): Promise<void> {
  const base = await pendingManifestDirectory(workspace, !preview);
  if (!base) return;
  if (preview)
    throw new Error('A manifest transaction is unfinished. Run the command without --dry-run to recover it.');
  const resolved = await fs.realpath(workspace);
  await withClaim(base, () => recover(resolved, base));
}

export class ManifestInstallWriter {
  async write(
    workspace: string,
    files: readonly (InstallFile | VendorJournalEdit)[],
    shards?: string,
  ): Promise<Result<void>> {
    return this.commit(workspace, files, undefined, undefined, shards);
  }

  async writeCapture(
    workspace: string,
    files: readonly CaptureFile[],
    finalize: () => Promise<void>,
    receiptPackage?: string,
    shards?: string,
  ): Promise<Result<void>> {
    return this.commit(workspace, files, finalize, receiptPackage, shards);
  }

  private async commit(
    workspace: string,
    files: readonly (InstallFile | CaptureFile)[],
    finalize?: () => Promise<void>,
    receiptPackage?: string,
    shards?: string,
  ): Promise<Result<void>> {
    const bag = new DiagnosticBag();
    try {
      await fs.mkdir(workspace, { recursive: true });
      if (finalize && (await stat(workspace))?.isSymbolicLink())
        throw new Error('Expected an ordinary directory: ' + workspace);
      workspace = await fs.realpath(workspace);
      const base = await projectTransactionsDirectory(workspace, true);
      await withClaim(base, async () => {
        await recover(workspace, base);
        if (!files.length) return finalize?.();
        const directory = join(base, 'manifest-' + randomUUID());
        const staging = directory + '.preparing';
        await transactionStep(manifestStep(staging, 'publish', 'create the manifest staging directory', staging), () =>
          fs.mkdir(staging, { mode: 0o700 }),
        );
        const journal: Journal = { version: 1, entries: [], shards };
        try {
          for (const [i, file] of files.entries()) {
            await transactionStep(
              manifestStep(directory, 'publish', 'prepare the project file', join(workspace, file.name)),
              async () => {
                validateName(file.name);
                const activePath = join(workspace, file.name);
                const link =
                  !finalize && !file.name.includes('/') && (await stat(activePath))?.isSymbolicLink()
                    ? patchHash(await fs.realpath(activePath))
                    : null;
                const target = await targetPath(workspace, file.name, link);
                const original = await regular(target);
                if (file.expected !== undefined && (original?.toString('utf8') ?? null) !== file.expected)
                  throw new Error(
                    (finalize
                      ? 'The project file changed during patch capture. Retry: '
                      : 'The project file changed since it was read. Retry: ') + file.name,
                  );
                const after = file.contents === null ? null : Buffer.from(file.contents);
                const mode = original === null ? undefined : (await fs.lstat(target)).mode & 0o777;
                journal.entries.push({ name: file.name, before: digest(original), after: digest(after), link });
                if (original !== null) await stageFile(staging, i + '.previous', original, mode);
                if (after !== null) await stageFile(staging, i + '.pending', after, mode);
              },
            );
          }
          if (receiptPackage)
            journal.receipt = { name: receiptPackage, before: digest(await receiptBytes(workspace, receiptPackage)) };
          const serialized = Buffer.from(JSON.stringify(journal));
          readJournal(serialized);
          await stageFile(staging, 'journal.json', serialized, 0o600);
          await transactionStep(
            { ...manifestStep(staging, 'publish', 'activate the manifest journal at', directory), sourcePath: staging },
            () => fs.rename(staging, directory),
          );
        } catch (error) {
          const primary = TransactionFailure.at(
            manifestStep(directory, 'publish', 'prepare the manifest journal', staging),
            error,
          );
          try {
            await fs.rm(staging, { recursive: true, force: true });
          } catch (cleanup) {
            throw TransactionFailure.combine(
              primary,
              TransactionFailure.at(manifestStep(directory, 'cleanup', 'remove staging directory', staging), cleanup),
            );
          }
          throw primary;
        }
        try {
          for (const [i, entry] of journal.entries.entries()) {
            const step = manifestStep(
              directory,
              'publish',
              entry.after === null ? 'remove the project file' : 'write the project file',
              join(workspace, entry.name),
            );
            await transactionStep(step, async () => {
              const activePath = await targetPath(workspace, entry.name, entry.link);
              step.filePath = activePath;
              if (entry.after !== null) step.sourcePath = join(directory, i + '.pending');
              if (digest(await regular(activePath)) !== entry.before)
                throw new Error('The project file changed while uapkg was preparing ' + activePath);
              if (entry.before === entry.after) return;
              await mark(directory, i + '.started');
              if (entry.after === null) await fs.unlink(activePath);
              else {
                await fs.mkdir(dirname(activePath), { recursive: true });
                try {
                  await publish(directory, activePath, i + '.pending', entry.after, entry.before);
                } catch (error) {
                  if (entry.before !== null || codeOf(error) !== 'EEXIST') throw error;
                  await mark(directory, i + '.occupied');
                  throw new Error('A file appeared while saving ' + activePath + '. Retry the command.');
                }
              }
              await mark(directory, i + '.applied');
            });
          }
          if (journal.receipt) {
            const marker = join(directory, 'finalizing');
            await transactionStep(
              manifestStep(directory, 'publish', 'write the receipt finalization marker', marker),
              () => fs.writeFile(marker, '', { flag: 'wx', mode: 0o600 }),
            );
          }
          if (finalize)
            await transactionStep(
              manifestStep(directory, 'publish', 'finalize project changes in', workspace),
              finalize,
            );
          if (shards) {
            const outputs = join(base, shards);
            await transactionStep(
              {
                participant: 'installation',
                phase: 'commit',
                operation: 'write the installation commit marker',
                filePath: join(outputs, 'committed'),
                journalPath: outputs,
              },
              async () => {
                if (!(await stateDirectoryExists(outputs, false)))
                  throw new Error('Missing shard transaction: ' + outputs);
                await mark(outputs, 'committed');
              },
            );
          }
        } catch (error) {
          bag.mergeArray(
            TransactionFailure.at(manifestStep(directory, 'publish', 'publish changes in', workspace), error)
              .diagnostics,
          );
          await transactionStep(manifestStep(directory, 'rollback', 'recover the manifest journal', directory), () =>
            recoverJournal(workspace, directory, journal),
          );
          return;
        }
        await retire(directory);
      });
    } catch (error) {
      bag.mergeArray(
        TransactionFailure.at(manifestStep(workspace, 'publish', 'prepare the project directory', workspace), error)
          .diagnostics,
      );
    }
    return bag.toResult(undefined);
  }
}

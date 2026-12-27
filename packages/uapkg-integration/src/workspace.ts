import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { IntegrationStaging, processIsAlive } from '#integration/IntegrationStaging.ts';

export const ownershipFile = '.uapkg/integration-ownership.json';
const journalFile = '.uapkg/state/integration-transaction.json';
const fileChange = z.strictObject({ file: z.string(), before: z.string().nullable(), after: z.string().nullable() });
type Change = z.infer<typeof fileChange>;
const journal = z.strictObject({
  version: z.literal(1),
  pid: z.number().int().nonnegative(),
  changes: z.array(fileChange).nonempty(),
});

/** Only the workspace's own descriptors and Unreal source files can be edited, including during recovery. */
function isWritableFile(file: string): boolean {
  if (file === ownershipFile) return true;
  if (/^[^/\\:]+\.u(?:project|plugin)$/i.test(file)) return true;
  return /^Source\/.+\.(?:Build|Target)\.cs$/i.test(file);
}

function checkedPath(root: string, relative: string): string {
  const segments = relative.split('/');
  if (segments.some((name) => !name || name === '.' || name === '..' || /[\\:\0]/.test(name))) {
    throw new Error(`Unsafe workspace path: ${relative}`);
  }
  let current = root;
  for (const name of segments) {
    current = path.join(current, name);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Workspace path traverses a link: ${relative}`);
  }
  return current;
}

function read(file: string): string | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

export class Workspace {
  readonly root: string;
  private readonly installedRoots: string[];
  private readonly original = new Map<string, string | null>();
  private readonly updated = new Map<string, string | null>();
  constructor(root: string, installedRoots: readonly string[] = [], preview = false) {
    this.root = fs.realpathSync(root);
    this.installedRoots = installedRoots.map((dir) => path.resolve(this.root, dir));
    if (!preview) IntegrationStaging.cleanAbandoned(this.root, this.transactionPath);
    this.recover(preview);
  }
  installed(relative: string): boolean {
    const full = path.resolve(this.root, relative);
    return this.installedRoots.some((dir) => {
      const sub = path.relative(dir, full);
      return sub === '' || (sub !== '..' && !sub.startsWith('..' + path.sep) && !path.isAbsolute(sub));
    });
  }
  path(relative: string): string {
    if (this.installed(relative)) throw new Error(`Integration target belongs to an installed package: ${relative}`);
    return checkedPath(this.root, relative);
  }
  private readonly transactionPath = (file: string): string => {
    if (
      !isWritableFile(file) &&
      file !== journalFile &&
      !/^\.uapkg\/state\/integration-recovery-[a-f\d]{64}-\d+\.json$/.test(file)
    )
      throw new Error('Invalid integration transaction target: ' + file);
    return this.path(file);
  };
  get(file: string): string | null {
    if (!this.original.has(file)) this.original.set(file, read(this.path(file)));
    return this.updated.has(file) ? this.updated.get(file)! : this.original.get(file)!;
  }
  set(file: string, after: string | null): void {
    if (!isWritableFile(file)) throw new Error(`Invalid integration target: ${file}`);
    this.get(file);
    this.updated.set(file, after);
  }
  changes(checkWritable = false): Change[] {
    const changes: Change[] = [];
    for (const [file, after] of this.updated) {
      const before = this.original.get(file)!;
      if (before !== after) changes.push({ file, before, after });
    }
    if (checkWritable) this.check(changes, false);
    return changes;
  }
  commit(): string[] {
    const changes = this.changes();
    if (!changes.length) return [];
    // Publish the complete journal with a no-overwrite atomic link before the first edit.
    const target = this.path(journalFile);
    this.check(changes, false);
    return IntegrationStaging.run(this.root, this.transactionPath, (scratch) => {
      scratch.write(journalFile, JSON.stringify({ version: 1, pid: process.pid, changes }), 'create');
      // A competing transaction might have finished while we were planning. Reject stale input
      // before editing and leave the workspace free for the next attempt.
      try {
        this.check(changes, false);
      } catch (error) {
        fs.unlinkSync(target);
        throw error;
      }
      try {
        this.apply(changes, scratch);
        fs.unlinkSync(target);
      } catch (error) {
        // Release the process claim after a recoverable I/O failure in a long-running consumer.
        scratch.write(journalFile, JSON.stringify({ version: 1, pid: 0, changes }), 'replace');
        throw error;
      }
      return changes.map((change) => change.file);
    });
  }
  private recover(preview: boolean): void {
    const target = this.path(journalFile);
    const raw = read(target);
    if (raw === null) return;
    if (preview)
      throw new Error('A project integration change is unfinished. Run the command without --dry-run to finish it.');
    const parsed = journal.parse(JSON.parse(raw));
    if (parsed.pid && processIsAlive(parsed.pid))
      throw new Error('Another integration transaction is in progress. Retry when it finishes.');
    IntegrationStaging.run(this.root, this.transactionPath, (scratch) => {
      const recovery = this.claimRecovery(raw, scratch);
      try {
        if (read(target) !== raw) return; // Another process completed recovery first.
        this.check(parsed.changes, true);
        this.apply(parsed.changes, scratch);
        fs.unlinkSync(target);
        // Only retire earlier claims once the journal is gone. An open slot would let another
        // recovery claim the same journal while these edits were still being applied.
        for (const stale of recovery.staleClaims) fs.rmSync(stale, { force: true });
      } finally {
        fs.rmSync(recovery.file, { force: true });
      }
    });
  }
  /** A crashed recovery cannot hold its successor hostage. Each claimant has its own immutable slot. */
  private claimRecovery(raw: string, scratch: IntegrationStaging): { file: string; staleClaims: string[] } {
    const id = createHash('sha256').update(raw).digest('hex');
    const base = '.uapkg/state/integration-recovery-' + id;
    const staleClaims: string[] = [];
    for (;;) {
      const relative = base + '-' + staleClaims.length + '.json';
      const file = this.path(relative);
      try {
        scratch.write(relative, JSON.stringify(process.pid), 'create');
        return { file, staleClaims };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const claim = read(file);
        if (claim === null) continue;
        if (processIsAlive(z.number().int().positive().parse(JSON.parse(claim)))) {
          throw new Error('Another process is recovering the integration transaction. Retry when it finishes.');
        }
        staleClaims.push(file);
      }
    }
  }
  private check(changes: Change[], allowApplied: boolean): void {
    const seen = new Set<string>();
    for (const c of changes) {
      if (!isWritableFile(c.file) || seen.has(c.file))
        throw new Error(`Invalid integration transaction target: ${c.file}`);
      seen.add(c.file);
      const full = this.path(c.file);
      const actual = read(full);
      if (actual !== c.before && !(allowApplied && actual === c.after)) {
        throw new Error(
          `Integration conflict in ${c.file}: the file changed during the transaction. Preserve your edits and resolve the difference before retrying.`,
        );
      }
      const directory = path.dirname(full);
      fs.accessSync(c.file === ownershipFile && !fs.existsSync(directory) ? this.root : directory, fs.constants.W_OK);
      if (actual !== null && actual !== c.after) {
        if (!(fs.statSync(full).mode & 0o222))
          throw new Error(`Integration target is read-only: ${c.file}. Make the file writable before retrying.`);
        fs.accessSync(full, fs.constants.W_OK);
      }
    }
  }
  private apply(changes: Change[], scratch: IntegrationStaging): void {
    for (const change of changes) {
      const file = this.path(change.file);
      const actual = read(file);
      if (actual === change.after) continue;
      if (actual !== change.before)
        throw new Error(`Integration conflict: ${change.file} changed before its edit could be applied.`);
      scratch.write(change.file, change.after, 'replace');
    }
  }
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { projectTransactionsDirectory, sha256 } from '@uapkg/common';
import { transactionStep } from '@uapkg/diagnostics';

export type InstallStep =
  | { kind: 'plugin' | 'mount' | 'refresh' | 'link'; name: string }
  | { kind: 'state'; path: string; before: string | null; after: string | null }
  | {
      kind: 'shard';
      path: string;
      staging: string;
      stagingId: string;
      copying?: boolean;
      before?: string;
      after?: string;
      original?: string;
      incoming?: string;
    };

const current = new AsyncLocalStorage<InstallContext>();

/** Only publication participates. Independent plugin/link/patch operations keep their own journals. */
export function currentInstall(workspace: string) {
  const tx = current.getStore();
  return tx && !relative(tx.workspace, workspace) ? tx : undefined;
}

export async function regularText(path: string): Promise<string | null> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return null;
  if (!info.isFile()) throw new Error('Expected an ordinary installation file at ' + path);
  return readFile(path, 'utf8');
}

/** The manifest writer and generated shard publisher share this decision with every enlisted writer. */
export class InstallContext {
  readonly sources = new Map<string, string>();
  readonly operations: { name: string; apply: () => Promise<void> }[] = [];
  readonly observations: (() => void)[] = [];
  private sequence = 0;
  private started = false;
  readonly id = 'install-' + randomUUID();
  readonly directory: string;

  readonly workspace: string;
  private constructor(workspace: string, base: string) {
    this.workspace = workspace;
    this.directory = join(base, this.id);
  }

  static async create(workspace: string) {
    const tx = new InstallContext(workspace, await projectTransactionsDirectory(workspace, true));
    await mkdir(tx.directory, { mode: 0o700 });
    return tx;
  }

  stage() {
    return join(this.directory, 'src-' + randomUUID());
  }

  defer(name: string, apply: () => Promise<void>) {
    if (this.started) throw new Error('Installation is already publishing.');
    this.operations.push({ name, apply });
  }

  get published() {
    return this.started;
  }

  async activate() {
    if (this.started) throw new Error('Installation already started.');
    this.started = true;
    await current.run(this, async () => {
      for (const { apply } of this.operations) await apply();
    });
  }

  publish<T>(work: () => Promise<T>) {
    return current.run(this, work);
  }

  async enroll(kind: 'plugin' | 'mount' | 'refresh' | 'link', name: string) {
    await this.record({ kind, name });
  }

  async saveState(file: string, contents: string | null) {
    const before = await regularText(file);
    if (before === contents) return;
    await this.record({
      kind: 'state',
      path: relative(this.workspace, file).split(sep).join('/'),
      before,
      after: contents === null ? null : sha256(contents),
    });
  }

  async record(step: InstallStep) {
    const path = join(this.directory, String(++this.sequence).padStart(9, '0') + '.json');
    await this.write(path, step);
    return (next: InstallStep) => this.write(path, next);
  }

  private async write(path: string, step: InstallStep) {
    const handle = await open(path + '.pending', 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(step));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(path + '.pending', path);
  }

  async commit() {
    const path = join(this.directory, 'committed');
    await transactionStep(
      {
        participant: 'installation',
        phase: 'commit',
        operation: 'record the installation decision at',
        filePath: path,
        journalPath: this.directory,
      },
      async () => {
        if ((await regularText(path)) === null) await writeFile(path, '', { flag: 'wx', mode: 0o600 });
      },
    );
  }
}

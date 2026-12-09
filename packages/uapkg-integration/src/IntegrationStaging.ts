import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { projectTransactionsDirectorySync } from '@uapkg/common';

const scratchName = /^integration-([1-9]\d*)-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
type TargetPath = (relative: string) => string;

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Scratch belongs to a single process. The integration journal holds the contents needed for recovery. */
export class IntegrationStaging {
  private constructor(
    private readonly directory: string,
    private readonly targetPath: TargetPath,
  ) {}

  static cleanAbandoned(root: string, targetPath: TargetPath): void {
    const parent = projectTransactionsDirectorySync(root, false);
    if (!fs.existsSync(parent)) return;
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      const match = scratchName.exec(entry.name);
      if (entry.isDirectory() && match && !processIsAlive(Number(match[1])))
        new IntegrationStaging(path.join(parent, entry.name), targetPath).remove();
    }
  }

  static run<T>(root: string, targetPath: TargetPath, action: (scratch: IntegrationStaging) => T): T {
    const parent = projectTransactionsDirectorySync(root, true);
    const directory = path.join(parent, 'integration-' + process.pid + '-' + randomUUID());
    fs.mkdirSync(directory, { mode: 0o700 });
    const scratch = new IntegrationStaging(directory, targetPath);
    try {
      return action(scratch);
    } finally {
      scratch.remove();
    }
  }

  private fallbackPath(target: string): string {
    return path.join(path.dirname(target), '.uapkg-' + path.basename(this.directory) + '.tmp');
  }

  private remove(): void {
    const record = path.join(this.directory, 'fallback.json');
    try {
      if (!fs.lstatSync(record).isFile()) throw new Error('Invalid integration staging record: ' + record);
      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      const file = fs.openSync(record, fs.constants.O_RDONLY | noFollow);
      let relative: unknown;
      try {
        relative = JSON.parse(fs.readFileSync(file, 'utf8'));
      } finally {
        fs.closeSync(file);
      }
      if (typeof relative !== 'string') throw new Error('Invalid integration staging record: ' + record);
      fs.rmSync(this.fallbackPath(this.targetPath(relative)), { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const name of ['fallback.json', 'fallback.new', 'pending']) {
      fs.rmSync(path.join(this.directory, name), { force: true });
    }
    try {
      fs.rmdirSync(this.directory);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }

  write(file: string, contents: string | null, action: 'create' | 'replace'): void {
    const target = this.targetPath(file);
    if (contents === null) {
      fs.unlinkSync(target);
      return;
    }
    const mode = action === 'create' ? 0o600 : (fs.lstatSync(target, { throwIfNoEntry: false })?.mode ?? 0o666);
    const publish = action === 'create' ? fs.linkSync : fs.renameSync;
    const staged = path.join(this.directory, 'pending');
    try {
      fs.writeFileSync(staged, contents, { flag: 'wx', mode, flush: true });
      try {
        publish(staged, target);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      }

      // A mounted target needs a same-volume source for atomic publication. Publish the cleanup
      // record before creating the sibling, so an interrupted run can remove that exact path.
      const record = path.join(this.directory, 'fallback.json');
      const next = path.join(this.directory, 'fallback.new');
      fs.writeFileSync(next, JSON.stringify(file), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(next, record);
      const fallback = this.fallbackPath(target);
      let created = false;
      try {
        const fd = fs.openSync(fallback, 'wx', mode);
        created = true;
        try {
          fs.writeFileSync(fd, contents);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        publish(fallback, target);
      } finally {
        if (created) fs.rmSync(fallback, { force: true });
        fs.unlinkSync(record);
      }
    } finally {
      fs.rmSync(staged, { force: true });
    }
  }
}

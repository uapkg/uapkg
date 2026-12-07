import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { patchTreePath } from '#package-manifest/patch/PluginPatch.ts';
import { createManifestWriteErrorDiagnostic, DiagnosticBag, type Result } from '@uapkg/diagnostics';

interface InstallFile {
  readonly name: 'uapkg.json' | 'uapkg.lock';
  readonly contents: string;
}
interface CaptureFile {
  readonly name: string;
  readonly contents: string | null;
  readonly expected: string | null;
}

interface StagedFile {
  readonly target: string;
  readonly pending: string;
  readonly backup?: string;
  committed: boolean;
  keepBackup: boolean;
  readonly removing: boolean;
  readonly creating: boolean;
}

/** Prepare the new manifest and lockfile on disk, keeping backups so a failed write can be rolled back. */
export class ManifestInstallWriter {
  async write(manifestRoot: string, files: readonly InstallFile[]): Promise<Result<void>> {
    return this.commit(manifestRoot, files);
  }

  /** Commit an authoring change and its receipt, restoring the prior project files if activation fails. */
  async writeCapture(
    manifestRoot: string,
    files: readonly CaptureFile[],
    finalize: () => Promise<void>,
  ): Promise<Result<void>> {
    return this.commit(manifestRoot, files, finalize);
  }

  private async commit(
    manifestRoot: string,
    files: readonly (InstallFile | CaptureFile)[],
    finalize?: () => Promise<void>,
  ): Promise<Result<void>> {
    const bag = new DiagnosticBag();
    const staged: StagedFile[] = [];
    let activePath = manifestRoot;
    try {
      await fs.mkdir(manifestRoot, { recursive: true });
      for (const file of files) {
        activePath = join(manifestRoot, file.name);
        if ('expected' in file) {
          activePath = await patchTreePath(manifestRoot, file.name);
          await fs.mkdir(dirname(activePath), { recursive: true });
        }
        let original: Buffer | undefined;
        let mode: number | undefined;
        let info: Stats | undefined;
        try {
          info = await fs.lstat(activePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (info) {
          if (info.isSymbolicLink()) {
            if ('expected' in file) throw new Error('Patch capture cannot follow a project file link: ' + file.name);
            activePath = await fs.realpath(activePath);
            info = await fs.stat(activePath);
          }
          if (!info.isFile()) throw new Error('Expected a regular manifest or lockfile.');
          original = await fs.readFile(activePath);
          mode = info.mode & 0o777;
        }
        if ('expected' in file && (original?.toString('utf8') ?? null) !== file.expected)
          throw new Error('The project file changed during patch capture. Retry: ' + file.name);
        const identity = randomUUID();
        // Write beside the file a symlink points to so the final rename stays on that volume and preserves the link.
        const destinationDirectory = dirname(activePath);
        const entry: StagedFile = {
          target: activePath,
          pending: join(destinationDirectory, `.${basename(file.name)}.${identity}.pending`),
          backup:
            original === undefined
              ? undefined
              : join(destinationDirectory, `.${basename(file.name)}.${identity}.previous`),
          removing: file.contents === null,
          creating: 'expected' in file && file.expected === null && file.contents !== null,
          committed: false,
          keepBackup: false,
        };
        staged.push(entry);
        if (entry.backup) await fs.writeFile(entry.backup, original!, { flag: 'wx', mode });
        if (file.contents !== null) await fs.writeFile(entry.pending, file.contents, { flag: 'wx', mode });
      }
      for (const entry of staged) {
        activePath = entry.target;
        if (entry.removing) await fs.unlink(entry.target);
        else if (entry.creating) {
          // A file may have appeared since staging. Publish the completed file without replacing it.
          try {
            await fs.link(entry.pending, entry.target);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EEXIST')
              throw new Error(`"${entry.target}" appeared while saving project files. Retry the command.`);
            if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code ?? '')) throw error;
            // Some shared drives do not support hard links. Exclusive copy still protects an occupied name.
            await fs.copyFile(entry.pending, entry.target, constants.COPYFILE_EXCL);
          }
        } else await fs.rename(entry.pending, entry.target);
        entry.committed = true;
      }
      await finalize?.();
    } catch (error) {
      bag.add(createManifestWriteErrorDiagnostic(activePath, error instanceof Error ? error.message : String(error)));
      for (const entry of [...staged].reverse()) {
        if (!entry.committed) continue;
        try {
          if (entry.backup) await fs.rename(entry.backup, entry.target);
          else await fs.unlink(entry.target);
        } catch (recoveryError) {
          entry.keepBackup = true;
          const recovery = entry.backup ? ` The backup of the original file is at ${entry.backup}.` : '';
          bag.add(
            createManifestWriteErrorDiagnostic(
              entry.target,
              `Could not restore the previous file: ${String(recoveryError)}.${recovery}`,
            ),
          );
        }
      }
    } finally {
      for (const entry of staged) {
        const cleanup = [entry.pending, ...(entry.backup && !entry.keepBackup ? [entry.backup] : [])];
        for (const path of cleanup) {
          // Each write uses unique temporary filenames, so a later write can proceed if cleanup fails.
          await fs.unlink(path).catch(() => undefined);
        }
      }
    }
    return bag.toResult(undefined);
  }
}

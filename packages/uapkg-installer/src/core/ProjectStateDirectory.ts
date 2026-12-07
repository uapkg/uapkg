import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Check each component before using it so a directory link cannot redirect state into another checkout. */
export async function stateDirectoryExists(path: string, create: boolean): Promise<boolean> {
  if (create) {
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    if (!(await lstat(path)).isDirectory())
      throw new Error(`A file or link occupies "${path}". Rename it so uapkg can create its folder, then retry.`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

async function ignoreState(directory: string): Promise<void> {
  const path = join(directory, '.gitignore');
  // The first writer creates the file exclusively. Other writers preserve existing rules.
  try {
    await writeFile(path, '*\n', { flag: 'wx' });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const entry = await lstat(path);
  if (!entry.isFile()) throw new Error('Expected a regular Git ignore file at ' + path + '.');
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const rules = await readFile(path, { encoding: 'utf8', flag: constants.O_RDONLY | noFollow });
  const lastRule = rules
    .split(/\r?\n/)
    .reverse()
    .find((line) => line !== '' && !line.startsWith('#'));
  if (lastRule === '*') return;
  const file = await open(path, constants.O_WRONLY | constants.O_APPEND | noFollow);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino)
      throw new Error('Git ignore file changed at ' + path + '.');
    if (opened.nlink !== 1) throw new Error('Cannot update a shared Git ignore file at ' + path + '.');
    // Append without rewriting custom rules. Concurrent appends have the same Git meaning.
    await file.appendFile((rules && !rules.endsWith('\n') ? '\n' : '') + '*\n');
  } finally {
    await file.close();
  }
}

export async function projectStateDirectory(workspace: string, mode: 'read' | 'write' | 'backfill'): Promise<string> {
  const uapkg = join(workspace, '.uapkg');
  const state = join(uapkg, 'state');
  const create = mode === 'write';
  if ((await stateDirectoryExists(uapkg, create)) && (await stateDirectoryExists(state, create)) && mode !== 'read')
    await ignoreState(state);
  return state;
}

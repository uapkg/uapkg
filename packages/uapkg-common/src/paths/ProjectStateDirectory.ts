import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from '#common/hash/sha256.ts';

type StateMode = 'read' | 'write' | 'backfill';

export function installedReceiptPath(workspace: string, packageName: string): string {
  return join(workspace, '.uapkg', 'state', 'installed', sha256(packageName) + '.json');
}

function requireDirectory(path: string, entry: { isDirectory(): boolean } | undefined): boolean {
  if (entry && !entry.isDirectory())
    throw new Error(`A file or link occupies "${path}". Rename it so uapkg can create its folder, then retry.`);
  return !!entry;
}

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
    return requireDirectory(path, await lstat(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

function stateDirectoryExistsSync(path: string, create: boolean): boolean {
  if (create) {
    try {
      mkdirSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return requireDirectory(path, lstatSync(path, { throwIfNoEntry: false }));
}

function ignoreState(directory: string): void {
  const path = join(directory, '.gitignore');
  // The first writer creates the file exclusively. Other writers preserve existing rules.
  try {
    writeFileSync(path, '*\n', { flag: 'wx' });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const entry = lstatSync(path);
  if (!entry.isFile()) throw new Error('Expected a regular Git ignore file at ' + path + '.');
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const reader = openSync(path, constants.O_RDONLY | noFollow);
  let rules: string;
  try {
    rules = readFileSync(reader, 'utf8');
  } finally {
    closeSync(reader);
  }
  const lastRule = rules
    .split(/\r?\n/)
    .reverse()
    .find((line) => line !== '' && !line.startsWith('#'));
  if (lastRule === '*') return;
  const file = openSync(path, constants.O_WRONLY | constants.O_APPEND | noFollow);
  try {
    const opened = fstatSync(file);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino)
      throw new Error('Git ignore file changed at ' + path + '.');
    if (opened.nlink !== 1) throw new Error('Cannot update a shared Git ignore file at ' + path + '.');
    // Append without rewriting custom rules. Concurrent appends have the same Git meaning.
    writeFileSync(file, (rules && !rules.endsWith('\n') ? '\n' : '') + '*\n');
  } finally {
    closeSync(file);
  }
}

export async function projectStateDirectory(workspace: string, mode: StateMode): Promise<string> {
  const uapkg = join(workspace, '.uapkg');
  const state = join(uapkg, 'state');
  const create = mode === 'write';
  if ((await stateDirectoryExists(uapkg, create)) && (await stateDirectoryExists(state, create)) && mode !== 'read')
    ignoreState(state);
  return state;
}

/** A forced switch can preserve user files. They must survive deletion of the generated state. */
export async function projectPreservedDirectory(workspace: string, create: boolean): Promise<string> {
  const root = join(workspace, '.uapkg');
  const preserved = join(root, 'preserved');
  if ((await stateDirectoryExists(root, create)) && (await stateDirectoryExists(preserved, create)) && create)
    ignoreState(preserved);
  return preserved;
}

/** The integration API also supports synchronous workspace transactions. */
export function projectStateDirectorySync(workspace: string, mode: StateMode): string {
  const uapkg = join(workspace, '.uapkg');
  const state = join(uapkg, 'state');
  for (const directory of [uapkg, state]) {
    if (!stateDirectoryExistsSync(directory, mode === 'write')) return state;
  }
  if (mode !== 'read') ignoreState(state);
  return state;
}

export async function projectTransactionsDirectory(workspace: string, create: boolean): Promise<string> {
  const state = await projectStateDirectory(workspace, create ? 'write' : 'read');
  const directory = join(state, 'transactions');
  await stateDirectoryExists(directory, create);
  return directory;
}

export function projectTransactionsDirectorySync(workspace: string, create: boolean): string {
  const state = projectStateDirectorySync(workspace, create ? 'write' : 'read');
  const directory = join(state, 'transactions');
  stateDirectoryExistsSync(directory, create);
  return directory;
}

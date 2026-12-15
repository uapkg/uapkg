import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Lockfile } from '@uapkg/package-manifest-schema';

/** A new patch must have a portable, unclaimed filename, even when a referenced file is missing. */
export async function availablePatchFilename(
  cwd: string,
  defaultFile: string,
  mapped: Record<string, string>,
  lock: Lockfile,
): Promise<string> {
  const directory = join(cwd, 'patches');
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && (!info.isDirectory() || info.isSymbolicLink()))
    throw new Error('Saving a new patch requires a regular "patches" directory in the project.');

  // Match filenames case-insensitively so the committed manifest also works on Windows.
  const paths = [
    ...Object.values(mapped),
    ...[...Object.values(lock.packages), ...Object.values(lock.shards ?? {})].flatMap((entry) =>
      entry.patch ? [entry.patch.path] : [],
    ),
    ...(info ? (await readdir(directory)).map((name) => 'patches/' + name) : []),
  ];
  const reserved = new Set(paths.map((path) => path.split('/').slice(0, 2).join('/').normalize('NFC').toLowerCase()));
  let file = defaultFile;
  for (let number = 2; reserved.has(file.normalize('NFC').toLowerCase()); number++)
    file = defaultFile.slice(0, -'.patch'.length) + '-' + number + '.patch';
  return file;
}

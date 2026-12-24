import { close, createWriteStream, open, write } from 'node:fs';
import { isSea } from 'node:sea';

// Node 26.14's single-executable VFS intercepts writev even for files on disk,
// but has no writev handler. Supplying only write keeps WriteStream's normal
// backpressure, partial-write retries and close handling without batching.
const archiveFs = isSea() ? { open, write, close } : undefined;

export function createArchiveWriteStream(path: string, mode?: number) {
  return createWriteStream(path, { fs: archiveFs, mode });
}

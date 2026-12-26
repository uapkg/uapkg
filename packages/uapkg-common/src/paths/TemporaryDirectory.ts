import { mkdtemp } from 'node:fs/promises';
import { basename, dirname, join, resolve, toNamespacedPath } from 'node:path';

/** Node's Windows mkdtemp binding does not convert ordinary paths like mkdir does.
 * Keep the extended path local to this call, including for UNC shares. */
export async function createTemporaryDirectory(prefix: string): Promise<string> {
  const absolute = resolve(prefix);
  const created = await mkdtemp(toNamespacedPath(absolute));
  return join(dirname(absolute), basename(created));
}

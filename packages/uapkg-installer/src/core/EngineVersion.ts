import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Only numeric release associations identify an engine version. Source build GUIDs and paths are local identifiers. */
export async function readProjectEngineVersion(root: string): Promise<string | undefined> {
  try {
    const descriptors = (await readdir(root, { withFileTypes: true })).filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.uproject'),
    );
    if (descriptors.length !== 1) return undefined;
    const descriptor = JSON.parse(await readFile(join(root, descriptors[0].name), 'utf8')) as {
      EngineAssociation?: unknown;
    };
    const value = descriptor.EngineAssociation;
    return typeof value === 'string' && /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

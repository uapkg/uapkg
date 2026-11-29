import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readRawMachineId } from '#client/NativeMachineId.ts';

export function deriveInstallationId(raw: string): string {
  const bytes = createHash('sha256').update('uapkg:installation-id:v1\0').update(raw, 'utf8').digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [
    bytes.subarray(0, 4),
    bytes.subarray(4, 6),
    bytes.subarray(6, 8),
    bytes.subarray(8, 10),
    bytes.subarray(10, 16),
  ]
    .map((part) => part.toString('hex'))
    .join('-');
}

async function readFallback(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (
    typeof value === 'object' &&
    value !== null &&
    'installationId' in value &&
    typeof value.installationId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.installationId)
  ) {
    return value.installationId;
  }
  throw new Error('Invalid stored client identity.');
}

export async function fallbackInstallationId(profileRoot: string): Promise<string> {
  const target = join(profileRoot, 'client.json');
  const saved = await readFallback(target);
  if (saved) return saved;

  const installationId = randomUUID();
  await mkdir(profileRoot, { recursive: true });
  const temporary = join(profileRoot, `.client-${installationId}.tmp`);
  await writeFile(temporary, JSON.stringify({ installationId }), { flag: 'wx', mode: 0o600 });
  try {
    // Publish the complete file without replacing an identity won by a concurrent invocation.
    await link(temporary, target);
    return installationId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const winner = await readFallback(target);
    if (winner) return winner;
    throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function installationIdForProfile(profileRoot: string): Promise<string> {
  const raw = await readRawMachineId();
  return raw ? deriveInstallationId(raw) : fallbackInstallationId(profileRoot);
}

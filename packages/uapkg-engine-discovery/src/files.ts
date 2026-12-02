import { readFile, stat } from 'node:fs/promises';

function missing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

export async function readText(filename: string): Promise<string | undefined> {
  try {
    const bytes = await readFile(filename);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    return bytes.toString('utf8').replace(/^\uFEFF/u, '');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

export async function statIfPresent(filename: string) {
  try {
    return await stat(filename);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

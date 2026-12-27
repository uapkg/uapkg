import type { BigIntStats } from 'node:fs';

type FileId = Pick<BigIntStats, 'dev' | 'ino'>;

// Node can expose NTFS IDs with the high bit set as negative bigints. Preserve
// the exact decimal strings in receipts, journals and ownership comparisons.
export function fileIdentityOf(info: FileId): string {
  return `${info.dev}:${info.ino}`;
}

export function entryIdentityOf(info: FileId & Pick<BigIntStats, 'birthtimeNs'>): string {
  return `${fileIdentityOf(info)}:${info.birthtimeNs}`;
}

export function isFileIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^\d+:-?\d+$/.test(value);
}

export function isEntryIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^\d+:-?\d+:-?\d+$/.test(value);
}

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { valid } from 'semver';
import type { ReleaseProduct } from './ReleaseContract.ts';

export function readReleaseNotes(
  product: ReleaseProduct,
  version: string,
  root = path.resolve(import.meta.dirname, '../..'),
): string {
  const changelog = path.join(root, product === 'cli' ? 'packages/uapkg' : 'launcher', 'CHANGELOG.md');
  const lines = readFileSync(changelog, 'utf8').split(/\r?\n/);
  const body: string[] = [];
  let found = false;
  let fence = '';
  for (const line of lines) {
    // A version heading inside a Markdown example belongs to the release body.
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = '';
    } else if (!fence && line.startsWith('## ')) {
      const heading = line.slice(3).trim();
      if (valid(heading)) {
        if (found) break;
        found = heading === version;
        continue;
      }
    }
    if (found) body.push(line);
  }
  if (!found) throw new Error(`No release notes for ${product} ${version} in ${changelog}.`);
  const first = body.findIndex((line) => line.trim());
  if (first === -1) return '';
  while (!body.at(-1)!.trim()) body.pop();
  return body.slice(first).join('\n');
}

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { maxSatisfying, parse, valid } from 'semver';
import { RELEASE_TAG_PREFIXES, type ReleaseProduct } from './ReleaseContract.ts';

export function formatReleaseHeading(
  repository: string,
  product: ReleaseProduct,
  version: string,
  publishedTags: string[],
): string {
  const prefix = RELEASE_TAG_PREFIXES[product];
  const stableVersions = publishedTags
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => tag.slice(prefix.length))
    .filter((candidate) => parse(candidate)?.prerelease.length === 0);
  const previous = maxSatisfying(stableVersions, `<${version}`);
  const label = previous
    ? `[${version}](https://github.com/${repository}/compare/${encodeURIComponent(prefix + previous)}...${encodeURIComponent(prefix + version)})`
    : version;
  return `## uapkg ${product} ${label} (${new Date().toISOString().slice(0, 10)})`;
}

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

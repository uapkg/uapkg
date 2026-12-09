import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Lexer, type MarkedToken } from 'marked';
import { maxSatisfying, parse, valid } from 'semver';
import { RELEASE_TAG_PREFIXES, type ReleaseProduct } from './ReleaseContract.ts';

export function formatReleaseBody(
  repository: string,
  product: ReleaseProduct,
  version: string,
  publishedTags: string[],
  changelog: string,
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
  const heading = `## uapkg ${product} ${label} (${new Date().toISOString().slice(0, 10)})`;
  const footer = `[View on releases.uapkg.dev](https://releases.uapkg.dev/${product}/${encodeURIComponent(version)}/)`;
  return [heading, changelog, footer].filter(Boolean).join('\n\n');
}

function versionBlocks(changelog: string, version: string): MarkedToken[] | undefined {
  const blocks = Lexer.lex(readFileSync(changelog, 'utf8')) as MarkedToken[];
  const start = blocks.findIndex((block) => block.type === 'heading' && block.depth === 2 && block.text === version);
  if (start === -1) return undefined;
  const body = blocks.slice(start + 1);
  const end = body.findIndex((block) => block.type === 'heading' && block.depth === 2 && valid(block.text));
  return end === -1 ? body : body.slice(0, end);
}

// Older changelogs include internal version bumps, sometimes even without a dependency label.
function collectDependencyUpdate(item: string, dependencies: Set<string>, links: Set<string>): boolean {
  if (/^- @uapkg\/[^\s@]+@\S+$/.test(item)) return true;
  const [label, ...children] = item.split('\n');
  const match = /^- Updated dependencies(?: \[(.*)\])?:$/.exec(label!);
  if (!match || !children.every((line) => /^  - \S+@\S+$/.test(line))) return false;
  const external = children.filter((line) => !line.startsWith('  - @uapkg/'));
  for (const line of external) dependencies.add(line);
  if (external.length && match[1]) {
    for (const link of match[1].split(', ')) links.add(link);
  }
  return true;
}

function combineCliNotes(changelogs: MarkedToken[][]): string {
  const sections = new Map(
    ['', 'Major Changes', 'Minor Changes', 'Patch Changes'].map((label) => [label, new Set<string>()]),
  );
  const dependencies = new Set<string>();
  const links = new Set<string>();
  for (const blocks of changelogs) {
    let section = sections.get('')!;
    for (const block of blocks) {
      if (block.type === 'heading' && block.depth === 3 && sections.has(block.text)) {
        section = sections.get(block.text)!;
      } else if (block.type === 'list' && !block.ordered) {
        for (const item of block.items) {
          const entry = item.raw.trimEnd();
          if (!collectDependencyUpdate(entry, dependencies, links)) section.add(entry);
        }
      } else if (block.type !== 'space') {
        section.add(block.raw.trimEnd());
      }
    }
  }
  if (dependencies.size) {
    const references = links.size ? ` [${[...links].join(', ')}]` : '';
    sections.get('Patch Changes')!.add([`- Updated dependencies${references}:`, ...dependencies].join('\n'));
  }

  // A changeset can have different bump levels across packages. Keep its highest one.
  const seen = new Set<string>();
  const body: string[] = [];
  for (const [label, entries] of sections) {
    const unique = [...entries].filter((entry) => !seen.has(entry));
    if (!unique.length) continue;
    if (label) body.push(`### ${label}`);
    body.push(...unique);
    for (const entry of unique) seen.add(entry);
  }
  return body.join('\n\n');
}

export function readReleaseNotes(
  product: ReleaseProduct,
  version: string,
  root = path.resolve(import.meta.dirname, '../..'),
): string {
  const changelog = path.join(root, product === 'cli' ? 'packages/uapkg' : 'launcher', 'CHANGELOG.md');
  const primary = versionBlocks(changelog, version);
  if (!primary) throw new Error(`No release notes for ${product} ${version} in ${changelog}.`);
  if (product === 'launcher')
    return primary
      .map((block) => block.raw)
      .join('')
      .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');

  const family = [primary];
  const packages = path.join(root, 'packages');
  const directories = readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'uapkg')
    .map((entry) => entry.name)
    .sort();
  for (const directory of directories) {
    const manifest = path.join(packages, directory, 'package.json');
    const sibling = path.join(packages, directory, 'CHANGELOG.md');
    if (!existsSync(manifest) || !existsSync(sibling)) continue;
    const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
    if (!name?.startsWith('@uapkg/')) continue;
    const notes = versionBlocks(sibling, version);
    if (notes) family.push(notes);
  }
  return combineCliNotes(family);
}

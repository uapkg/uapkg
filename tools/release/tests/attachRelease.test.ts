import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  attachReleaseAssets,
  createAttachmentAdapter,
  verifyPublishedRelease,
  type AttachmentAdapter,
} from '../attachRelease.ts';
import { artifactName, PLATFORMS, releaseTag, type ReleaseProduct } from '../ReleaseContract.ts';
import { inspectArtifact } from '../ReleaseArtifacts.ts';
import { readReleaseNotes } from '../ReleaseNotes.ts';
const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function temporary() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'uapkg-attachment-test-'));
  directories.push(directory);
  return directory;
}
function releaseCommands(tag: string, publishedTags: string[] = []) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-16T17:01:00-08:00'));
  return vi.fn((_command: string, args: string[], _input?: string) => ({
    status: 0,
    stdout: args.includes('--paginate')
      ? publishedTags.join('\n')
      : JSON.stringify({ tag_name: tag, draft: false, published_at: '2026-11-17T01:01:00Z', assets: [] }),
    stderr: '',
  }));
}
function fixture(product: ReleaseProduct = 'cli') {
  const directory = temporary();
  const version = '2.0.0-beta.1';
  const artifacts = PLATFORMS.map((platform) => {
    const file = path.join(directory, artifactName(product, version, platform));
    writeFileSync(file, `verified ${platform} payload`);
    return inspectArtifact(file, platform);
  });
  writeFileSync(
    path.join(directory, 'build.json'),
    JSON.stringify({
      schemaVersion: 1,
      product,
      version,
      artifacts,
      engineFormat: product === 'cli' ? 'sea' : undefined,
    }),
  );
  const remote = new Map<string, Buffer>();
  const uploads: string[] = [];
  const release = () => ({
    tagName: releaseTag(product, version),
    isDraft: false,
    publishedAt: '2026-11-01T12:34:56Z',
    assets: [...remote.keys()].map((name) => ({ name })),
  });
  const adapter: AttachmentAdapter = {
    getRelease: vi.fn(release),
    createRelease: vi.fn(release),
    download: vi.fn((_tag, name, output) => writeFileSync(path.join(output, name), remote.get(name)!)),
    verifySignature: vi.fn(),
    sign: vi.fn(() => writeFileSync(path.join(directory, 'SHASUMS256.txt.minisig'), 'new valid signature')),
    upload: vi.fn((_tag, file) => {
      const name = path.basename(file);
      if (remote.has(name)) throw new Error('Already exists');
      uploads.push(name);
      remote.set(name, readFileSync(file));
    }),
  };
  return { directory, version, product, artifacts, remote, uploads, adapter };
}
describe('immutable independent release attachment', () => {
  it.each([
    ['cli', '1.9.5', false, '@uapkg/cli@1.9.4'],
    ['cli', '2.9.5', false, '@uapkg/cli@2.9.4'],
    ['cli', '2.10.1+build.2', false, '@uapkg/cli@2.10.0+ci.1'],
    ['cli', '2.10.1-alpha.2', true, '@uapkg/cli@2.10.0+ci.1'],
    ['cli', '3.0.0', false, '@uapkg/cli@2.10.1+build.1'],
    ['launcher', '2.11.0', false, 'uapkg-launcher@2.10.1'],
    ['launcher', '1.0.0-beta.1', true, 'uapkg-launcher@0.9.9'],
    ['launcher', '0.9.0', false, null],
  ] as const)('publishes the release body and flags for %s %s', (product, version, prerelease, previous) => {
    const tag = releaseTag(product, version);
    const root = temporary();
    const directory = path.join(root, product === 'cli' ? 'packages/uapkg' : 'launcher');
    mkdirSync(directory, { recursive: true });
    const body = `### Patch Changes\n\n- A change to **${product}**.\n\n  With a [link](https://github.com/uapkg/uapkg).`;
    writeFileSync(
      path.join(directory, 'CHANGELOG.md'),
      `## 9.0.0\nNewer notes\n\n## ${version}\n\n${body}\n\n## 0.1.0\nOlder notes\n`,
    );
    const execute = releaseCommands(tag, [
      'uapkg-launcher@0.9.9',
      '@uapkg/cli@3.0.0',
      '@uapkg/cli@2.10.1+build.1',
      '@uapkg/cli@2.10.1-alpha.1',
      '@uapkg/cli@2.10.0+ci.1',
      'uapkg-launcher@2.10.1',
      '@uapkg/cli@1.9.4',
      '@uapkg/cli@2.9.9',
      '@uapkg/cli@2.9.4',
      '@uapkg/registry-core@2.10.1',
    ]);
    createAttachmentAdapter('uapkg/uapkg', 'public-key', 'a'.repeat(40), execute, root).createRelease(product, version);
    const [, lookup] = execute.mock.calls[0]!;
    expect(lookup).toEqual(
      expect.arrayContaining(['api', '--paginate', 'repos/uapkg/uapkg/releases?per_page=100', '--jq']),
    );
    const selection = lookup[lookup.indexOf('--jq') + 1]!;
    expect(selection).toContain('.draft == false');
    expect(selection).toContain('.prerelease == false');
    const [command, args, input] = execute.mock.calls[1]!;
    expect([command, ...args.slice(0, 3)]).toEqual(['gh', 'release', 'create', tag]);
    expect(args.filter((arg) => arg.startsWith('--latest'))).toEqual([`--latest=${!prerelease}`]);
    expect(args.includes('--prerelease')).toBe(prerelease);
    expect(args.slice(args.indexOf('--notes-file'), args.indexOf('--notes-file') + 2)).toEqual(['--notes-file', '-']);
    const versionText = previous
      ? `[${version}](https://github.com/uapkg/uapkg/compare/${encodeURIComponent(previous)}...${encodeURIComponent(tag)})`
      : version;
    const footer = `[View on releases.uapkg.dev](https://releases.uapkg.dev/${product}/${encodeURIComponent(version)}/)`;
    expect(input).toBe(`## uapkg ${product} ${versionText} (2026-11-17)\n\n${body}\n\n${footer}`);
  });
  it('preserves fenced version examples, dependency-only notes, and Markdown indentation', () => {
    const root = temporary();
    const directory = path.join(root, 'launcher');
    mkdirSync(directory);
    const body = [
      '    indented example',
      '',
      '~~~markdown',
      '## 2.0.0',
      '~~~',
      '',
      '- Updated dependencies []:',
      '  - example@1.0.0',
    ];
    writeFileSync(path.join(directory, 'CHANGELOG.md'), ['## 1.0.0', '', ...body, '', ''].join('\r\n'));
    expect(readReleaseNotes('launcher', '1.0.0', root)).toBe(body.join('\n'));
  });
  it('requires a matching changelog version and includes the footer even when the notes are empty', () => {
    const root = temporary();
    const directory = path.join(root, 'packages/uapkg');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'CHANGELOG.md'),
      '## 1.0.10\n\n- Another version\n\n## 1.0.1\n\n## 0.9.0\n\n- Older notes\n',
    );
    const tag = releaseTag('cli', '1.0.1');
    const execute = releaseCommands(tag);
    const adapter = createAttachmentAdapter('uapkg/uapkg', 'public-key', 'a'.repeat(40), execute, root);
    expect(() => adapter.createRelease('cli', '1.0.0')).toThrow(
      `No release notes for cli 1.0.0 in ${path.join(directory, 'CHANGELOG.md')}`,
    );
    expect(execute).not.toHaveBeenCalled();
    adapter.createRelease('cli', '1.0.1');
    expect(execute).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['release', 'create', tag, '--notes-file', '-']),
      '## uapkg cli 1.0.1 (2026-11-17)\n\n[View on releases.uapkg.dev](https://releases.uapkg.dev/cli/1.0.1/)',
    );
  });
  it('warns and publishes an unlinked heading if GitHub release history is unavailable', () => {
    const root = temporary();
    mkdirSync(path.join(root, 'launcher'));
    writeFileSync(path.join(root, 'launcher/CHANGELOG.md'), '## 1.0.1\n\n- Update the launcher.\n');
    const tag = releaseTag('launcher', '1.0.1');
    const execute = releaseCommands(tag);
    execute.mockReturnValueOnce({ status: 1, stdout: '', stderr: 'HTTP 503' });
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    createAttachmentAdapter('uapkg/uapkg', 'public-key', 'a'.repeat(40), execute, root).createRelease(
      'launcher',
      '1.0.1',
    );
    expect(warning).toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['release', 'create', tag]),
      '## uapkg launcher 1.0.1 (2026-11-17)\n\n- Update the launcher.\n\n[View on releases.uapkg.dev](https://releases.uapkg.dev/launcher/1.0.1/)',
    );
  });
  it.each(['cli', 'launcher'] as const)('publishes %s without npm and retries without replacements', (product) => {
    const test = fixture(product);
    // Release staging may contain reports. Only the platform archives and signed checksums are public assets.
    writeFileSync(path.join(test.directory, 'THIRD-PARTY-NOTICES.txt'), '{}');
    writeFileSync(path.join(test.directory, 'sbom.cdx.json'), '{}');
    const first = test.artifacts[0]!.fileName;
    test.remote.set(first, readFileSync(path.join(test.directory, first)));
    expect(attachReleaseAssets(test.directory, test.adapter)).toHaveLength(8);
    expect(test.adapter.getRelease).toHaveBeenCalledWith(releaseTag(product, test.version));
    expect(test.uploads.slice(-2)).toEqual(['SHASUMS256.txt', 'SHASUMS256.txt.minisig']);
    expect([...test.remote.keys()].sort()).toEqual(
      [...test.artifacts.map((artifact) => artifact.fileName), 'SHASUMS256.txt', 'SHASUMS256.txt.minisig'].sort(),
    );
    expect(attachReleaseAssets(test.directory, test.adapter)).toEqual([]);
    expect(test.adapter.sign).toHaveBeenCalledTimes(1);
    const entry = verifyPublishedRelease(temporary(), product, test.version, test.adapter);
    expect(entry.publishedAt).toBe('2026-11-01T12:34:56Z');
    expect(entry.files).toEqual(PLATFORMS);
  });
  it('checks every existing archive before any signing/upload', () => {
    const test = fixture();
    test.remote.set(test.artifacts.at(-1)!.fileName, Buffer.from('different build'));
    expect(() => attachReleaseAssets(test.directory, test.adapter)).toThrow('immutable');
    expect(test.adapter.sign).not.toHaveBeenCalled();
    expect(test.uploads).toEqual([]);
  });
  it('retains the original signature bytes on retries', () => {
    const test = fixture();
    test.remote.set('SHASUMS256.txt.minisig', Buffer.from('original signature'));
    attachReleaseAssets(test.directory, test.adapter);
    expect(test.adapter.sign).not.toHaveBeenCalled();
    expect(readFileSync(path.join(test.directory, 'SHASUMS256.txt.minisig'), 'utf8')).toBe('original signature');
  });
  it('does not accept partial, altered or badly signed remote releases as catalog input', () => {
    const test = fixture();
    expect(() => verifyPublishedRelease(temporary(), test.product, test.version, test.adapter)).toThrow(
      'missing required assets',
    );
    attachReleaseAssets(test.directory, test.adapter);
    test.remote.set(test.artifacts[0]!.fileName, Buffer.from('altered remote archive'));
    expect(() => verifyPublishedRelease(temporary(), test.product, test.version, test.adapter)).toThrow(
      'checksum mismatch',
    );
    test.adapter.verifySignature = () => {
      throw new Error('Invalid signature');
    };
    expect(() => verifyPublishedRelease(temporary(), test.product, test.version, test.adapter)).toThrow(
      'Invalid signature',
    );
  });
  it('never clobbers and does not translate authentication failures to missing releases', () => {
    const execute = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const adapter = createAttachmentAdapter('uapkg/uapkg', 'public-key', 'a'.repeat(40), execute);
    adapter.upload('uapkg-launcher@0.2.0', 'archive with spaces.tar.gz');
    expect(execute).toHaveBeenCalledWith(
      'gh',
      ['release', 'upload', 'uapkg-launcher@0.2.0', 'archive with spaces.tar.gz', '--repo', 'uapkg/uapkg'],
      undefined,
    );
    execute.mockReturnValue({ status: 1, stdout: '', stderr: 'HTTP 404' });
    expect(adapter.getRelease('uapkg-launcher@0.2.0')).toBeNull();
    execute.mockReturnValue({ status: 1, stdout: '', stderr: 'HTTP 403' });
    expect(() => adapter.getRelease('uapkg-launcher@0.2.0')).toThrow('Could not read release');
  });
});

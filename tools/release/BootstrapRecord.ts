import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readArchiveMember } from './ReleaseArtifacts.ts';
import { artifactName, assertExactVersion, parseChecksums, PLATFORMS } from './ReleaseContract.ts';

export const windowsTargets = ['win-x64', 'win-arm64'] as const;
export type WindowsTarget = (typeof windowsTargets)[number];

/** Read the reviewed template from the source of the release, including on a later retry. */
export function releasedSetupTemplate(repository: string, tag: string): string | undefined {
  const result = spawnSync(
    'gh',
    [
      'api',
      '--method',
      'GET',
      'repos/' + repository + '/contents/tools/release/uapkg-init.sh',
      '-f',
      'ref=' + tag,
      '-H',
      'Accept: application/vnd.github.raw+json',
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, UAPKG_RELEASE_SECRET_KEY: undefined },
    },
  );
  if (!result.error && result.status !== 0 && /HTTP 404/.test(result.stderr)) return undefined;
  if (result.error || result.status !== 0) throw new Error('Could not read the tagged launcher setup template.');
  return result.stdout;
}

export function windowsBinaryDigest(archive: string): string {
  const bytes = readArchiveMember(archive, 'uapkg.exe', true, 25 * 1024 * 1024);
  if (bytes.subarray(0, 2).toString() !== 'MZ')
    throw new Error('The verified Windows archive does not contain a supported launcher executable.');
  return createHash('sha256').update(bytes).digest('hex');
}

export function renderBootstrapRecord(
  template: string,
  version: string,
  sums: Buffer,
  windows: Partial<Record<WindowsTarget, string>>,
) {
  assertExactVersion(version);
  if (!template.startsWith('#!/bin/sh\n') || !template.includes('@UAPKG_VERSION@'))
    throw new Error('Invalid released setup script template.');
  const archiveHashes = parseChecksums(sums.toString(), 'launcher', version, PLATFORMS);
  let rendered = template.replaceAll('@UAPKG_VERSION@', version);
  for (const platform of PLATFORMS.filter((p) => !p.startsWith('win-'))) {
    const token = '@SHA_' + platform + '@';
    if (!rendered.includes(token)) throw new Error('Missing bootstrap target: ' + platform);
    rendered = rendered.replaceAll(token, archiveHashes.get(artifactName('launcher', version, platform))!);
  }
  for (const target of windowsTargets) {
    if (!/^[0-9a-f]{64}$/.test(windows[target] ?? '')) throw new Error('Missing Windows digest: ' + target);
  }
  const script = Buffer.from(rendered);
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      version,
      scriptSha256: createHash('sha256').update(script).digest('hex'),
      windows,
    }) + '\n',
  );
  return { script, manifest };
}

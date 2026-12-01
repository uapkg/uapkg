import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { artifactName, PLATFORMS } from '../ReleaseContract.ts';
import { renderBootstrapRecord, windowsBinaryDigest } from '../BootstrapRecord.ts';
import { archiveDirectory } from '../ReleaseArtifacts.ts';

const template = readFileSync(new URL('../uapkg-init.sh', import.meta.url), 'utf8');
const version = '1.2.3-beta.1';
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const windows = { 'win-x64': '1'.repeat(64), 'win-arm64': '2'.repeat(64) };
const checksumList = (digest: string) =>
  Buffer.from(PLATFORMS.map((p) => digest + '  ' + artifactName('launcher', version, p) + '\n').join(''));
const temps: string[] = [];
function temp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'uapkg-bootstrap-test-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('binds the rendered script and both raw executables to the release identity', async () => {
  const source = temp();
  const archive = path.join(temp(), 'launcher.tar.gz');
  const executable = Buffer.from('MZfixture');
  writeFileSync(path.join(source, 'uapkg.exe'), executable);
  await archiveDirectory(source, archive);
  expect(windowsBinaryDigest(archive)).toBe(hash(executable));
  writeFileSync(path.join(source, 'unexpected.txt'), 'extra member');
  await archiveDirectory(source, archive);
  expect(() => windowsBinaryDigest(archive)).toThrow('Expected only uapkg.exe');
  const { manifest, script } = renderBootstrapRecord(template, version, checksumList('a'.repeat(64)), windows);
  expect(script.toString()).not.toMatch(/@SHA_|@UAPKG_VERSION@/u);
  expect(JSON.parse(manifest.toString())).toEqual({ schemaVersion: 1, version, scriptSha256: hash(script), windows });
  expect(() => renderBootstrapRecord(template, version, checksumList('a'.repeat(64)), {})).toThrow('digest');
});

it.skipIf(process.platform === 'win32')(
  'runs only the verified executable and forwards installer arguments unchanged',
  async () => {
    const source = temp();
    const dir = temp();
    const archive = path.join(dir, 'launcher.tar.gz');
    writeFileSync(path.join(source, 'uapkg'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$TEST_ARGUMENTS"\n');
    await archiveDirectory(source, archive);
    const digest = hash(readFileSync(archive));
    const { script } = renderBootstrapRecord(template, version, checksumList(digest), windows);
    writeFileSync(path.join(dir, 'setup.sh'), script);
    writeFileSync(
      path.join(dir, 'curl'),
      '#!/bin/sh\nfor arg do case "$arg" in https://*) echo "$arg" > "$TEST_URL";; esac; done\ncp "$TEST_ARCHIVE" "$arg"\n',
      { mode: 0o700 },
    );
    const argsFile = path.join(dir, 'args');
    const urlFile = path.join(dir, 'url');
    const env = {
      ...process.env,
      PATH: dir + path.delimiter + process.env.PATH,
      TMPDIR: dir,
      TEST_ARCHIVE: archive,
      TEST_ARGUMENTS: argsFile,
      TEST_URL: urlFile,
    };
    const run = () =>
      spawnSync(
        'sh',
        [path.join(dir, 'setup.sh'), '--yes', '--platform', 'linux-x64-musl', '--install-dir', '/bin with spaces'],
        { env, encoding: 'utf8' },
      );
    expect(run().status).toBe(0);
    expect(readFileSync(argsFile, 'utf8')).toBe('--yes\n--install-dir\n/bin with spaces\n');
    expect(readFileSync(urlFile, 'utf8').trim()).toBe(
      'https://releases.uapkg.dev/launcher/' + version + '/' + artifactName('launcher', version, 'linux-x64-musl'),
    );
    rmSync(argsFile);
    writeFileSync(archive, 'corrupt');
    expect(run().stderr).toContain('failed SHA-256');
    expect(() => readFileSync(argsFile)).toThrow();
  },
);

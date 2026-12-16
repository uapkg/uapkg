import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { ManifestSchema } from '@uapkg/package-manifest-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string, game: string;
const manifest = { kind: 'project', name: 'sample', version: '1.0.0', vendor: true };
const inventory = '.uapkg/vendor.json';
const native = '.uapkg/bindings/shards/bindings.json';
const helper = 'Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs';
const put = (file: string, value: unknown) => {
  const target = join(game, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
};
const read = (path: string) => readFileSync(join(game, path), 'utf8');
const run = async (args: string[], expected = 0) => JSON.parse(await fixtureCli(game, [...args, '--json'], expected));
function source() {
  put('Game.uproject', { FileVersion: 3, Modules: [{ Name: 'Game', Type: 'Runtime' }] });
  put('Shards/Price/uapkg.json', { kind: 'shard', name: 'price', version: '1.0.0' });
  put('Shards/Price/include/shard.h', '#pragma once\nnamespace UAPKG_SHARD_NAMESPACE {}\n');
  put('Shards/Price/src/Price.cpp', '#include "../include/shard.h"\n');
  put('uapkg.json', { ...manifest, shards: { price: 'local:Shards/Price' } });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uapkg-vendor-cli-'));
  game = join(root, 'Game');
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  source();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('builds a relocatable snapshot and verifies it without state or a registry', async () => {
  await run(['install', '--dry-run']);
  expect(existsSync(join(game, inventory))).toBe(false);
  await run(['install']);
  const files = [inventory, native, helper, 'uapkg.lock'];
  const contents = files.map(read);
  for (const text of contents) expect(text).not.toContain(root.replaceAll('\\', '/'));
  const copy = join(root, 'Relocated');
  for (const path of ['Game.uproject', 'uapkg.json', 'uapkg.lock', inventory, '.uapkg/bindings', 'Plugins', 'Shards'])
    cpSync(join(game, path), join(copy, path), { recursive: true });
  game = copy;
  expect((await run(['vendor', 'verify'])).data).toMatchObject({ action: 'verify', plugins: 0, shards: 1 });
  expect(existsSync(join(game, '.uapkg/state'))).toBe(false);
  await run(['vendor', 'verify', '--index']);
  expect(lstatSync(join(game, 'Source/UapkgIndex')).isSymbolicLink()).toBe(true);
  expect(existsSync(join(game, '.uapkg/state/installed'))).toBe(false);
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await run(['install', '--frozen']);
  expect(files.map(read)).toEqual(contents);
  expect(existsSync(join(game, 'Source/UapkgIndex'))).toBe(false);
  put('Shards/Price/src/Extra.cpp', '// new unit');
  await run(['vendor', 'verify', '--index'], 1);
  await run(['install']);
  await run(['vendor', 'verify']);
  put(native, 'modified');
  await run(['vendor', 'verify'], 1);
  await run(['install', '--force'], 1);
  expect(read(native)).toBe('modified');
});

it('updates, removes and switches the snapshot without claiming unexpected files', async () => {
  put('uapkg.json', manifest);
  await run(['add', './Shards/Price']);
  await run(['vendor', 'verify']);
  await run(['update', '--shard', 'price']);
  await run(['vendor', 'verify']);
  const enabled = JSON.parse(read('uapkg.json'));
  put('uapkg.json', { ...enabled, vendor: false });
  await run(['install']);
  expect(existsSync(join(game, inventory))).toBe(false);
  expect(existsSync(join(game, native))).toBe(false);
  expect(existsSync(join(game, '.uapkg/state/shards/bindings.json'))).toBe(true);
  put('uapkg.json', enabled);
  await run(['install']);
  await run(['remove', '--shard', 'price']);
  expect((await run(['vendor', 'verify'])).data.shards).toBe(0);
  expect(existsSync(join(game, native))).toBe(false);
  put(inventory, '{"mine":true}');
  put('uapkg.json', { ...manifest, vendor: false });
  await run(['install'], 1);
  expect(read(inventory)).toBe('{"mine":true}');
});

it('blocks links, mounted local plugins, and external dependencies without touching sources', async () => {
  for (const kind of ['shard', 'plugin']) expect(ManifestSchema.safeParse({ ...manifest, kind }).success).toBe(false);
  expect(ManifestSchema.safeParse({ ...manifest, vendor: 'true' }).success).toBe(false);
  put('Tools/A/uapkg.json', { kind: 'plugin', name: 'tool', version: '1.0.0' });
  put('Tools/A/Tool.uplugin', { FileVersion: 3 });
  put('uapkg.json', { ...manifest, dependencies: { tool: 'local:Tools/A' } });
  expect(JSON.stringify(await run(['install'], 1))).toMatch(/mount/i);
  expect(existsSync(join(game, 'Plugins/uapkg/tool'))).toBe(false);
  put('Game.uproject', { FileVersion: 3, AdditionalPluginDirectories: [join(game, 'Tools')] });
  expect(JSON.stringify(await run(['install'], 1))).toMatch(/mount/i);
  renameSync(join(game, 'Tools'), join(root, 'External'));
  put('uapkg.json', { ...manifest, dependencies: { tool: 'local:../External/A' } });
  expect(JSON.stringify(await run(['install'], 1))).toMatch(/external/i);
  put('uapkg.json', { ...manifest, overrides: { tool: 'link:../External/A' } });
  expect(JSON.stringify(await run(['install'], 1))).toMatch(/unlink/i);
  expect(existsSync(join(root, 'External/A/Tool.uplugin'))).toBe(true);
  expect(existsSync(join(game, inventory))).toBe(false);
  renameSync(join(root, 'External'), join(game, 'Tools'));
  put('Game.uproject', { FileVersion: 3, AdditionalPluginDirectories: ['Tools'] });
  put('uapkg.json', { ...manifest, dependencies: { tool: 'local:Tools/A' } });
  await run(['install']);
  await run(['vendor', 'verify']);
  expect(existsSync(join(game, 'Plugins/uapkg/tool'))).toBe(false);
});

it('reports Git exclusions and byte conversions and leaves project Git files intact', async () => {
  execFileSync('git', ['init', '--quiet'], { cwd: game, windowsHide: true });
  put('.gitignore', '/Plugins/uapkg/\n');
  put('.gitattributes', '/.uapkg/bindings/** text eol=crlf\n');
  const diagnostics = (await run(['install'])).diagnostics;
  expect(diagnostics.map((d: { code: string }) => d.code)).toEqual(
    expect.arrayContaining(['VENDOR_GIT_IGNORED', 'VENDOR_GIT_CONVERSION']),
  );
  expect(read('.gitignore')).toBe('/Plugins/uapkg/\n');
  expect(read('.gitattributes')).toBe('/.uapkg/bindings/** text eol=crlf\n');
  put('.gitignore', '/.uapkg/integration-ownership.json\n');
  put('.uapkg/integration-ownership.json', { version: 1, plugins: [] });
  put('.gitattributes', '* -text\n/.uapkg/vendor.json filter=custom\n');
  const warnings = (await run(['vendor', 'verify'])).diagnostics;
  expect(warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'VENDOR_GIT_IGNORED',
        message: expect.stringContaining('integration-ownership.json'),
      }),
      expect.objectContaining({
        code: 'VENDOR_GIT_CONVERSION',
        message: expect.stringContaining('.uapkg/vendor.json'),
      }),
    ]),
  );
  const old = read(inventory);
  put('uapkg.json', { ...manifest, shards: { price: 'local:Shards/Price' }, dependencies: { missing: '^1' } });
  await run(['vendor', 'verify'], 1);
  expect(read(inventory)).toBe(old);
});

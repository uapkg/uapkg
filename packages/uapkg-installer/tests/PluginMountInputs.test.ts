import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sha256 } from '@uapkg/common';
import { readLocalPackage } from '@uapkg/package-manifest';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { pluginMountInputs } from '../src/core/PluginMountInputs.ts';

let base: string, source: string;
const plugin = { kind: 'plugin', name: 'mesh', version: '1.2.3' };

async function put(key: string, data = key) {
  const path = join(source, key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

function declare(...inputs: string[]) {
  return put('uapkg.json', JSON.stringify({ ...plugin, mount: { inputs } }));
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'uapkg-mount-'));
  source = join(base, 'source');
  await put('Mesh.uplugin', '{}');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('isolated plugin input discovery', () => {
  it('uses developer folders live, copies ordinary root files and excludes project outputs even in a plain checkout', async () => {
    for (const key of [
      'Source/Mesh/Mesh.cpp',
      'Content/Game.uasset',
      'Data Files/資料.json',
      'Build/Info.txt',
      'NOTICE',
      '.uapkg/state/mounts/old.json',
      '.git/HEAD',
      'node_modules/helper.js',
      '.env',
      'Intermediate/old.obj',
      'Saved/Logs/Game.log',
      'DerivedDataCache/data',
      'Binaries/Win64/UnrealEditor.modules',
      'Binaries/Win64/UnrealEditor-Mesh.dll',
      'Binaries/Win64/UnusedSDK.dll',
      'UnrealEditor.modules',
    ])
      await put(key);
    expect(await pluginMountInputs(source)).toEqual({
      links: ['Build', 'Content', 'Data Files', 'Source'],
      files: { 'Mesh.uplugin': sha256('{}'), NOTICE: sha256('NOTICE') },
      directories: [],
    });
  });

  it('includes SDK files and physical parents, keeping the lock independent of mutable SDK bytes', async () => {
    const game = join(base, 'game');
    await mkdir(game);
    const integrity = async () => (await readLocalPackage(game, '../source', plugin.name, 'plugin')).integrity;
    const sdk = 'Binaries/Win64/My SDK.dll';
    const support = 'Binaries/Win64/Data/settings.xml';
    const standard = 'Binaries/ThirdParty/Linux/libProvider.so';
    for (const item of [sdk, support, standard, 'Binaries/Win64/UnrealEditor.modules']) await put(item);
    await declare(sdk);
    const old = await integrity();
    await declare(sdk, 'Binaries/Win64/Data');
    const locked = await integrity();
    expect(locked).not.toBe(old);
    const before = await pluginMountInputs(source);
    expect(before.directories).toEqual([
      'Binaries',
      'Binaries/ThirdParty',
      'Binaries/ThirdParty/Linux',
      'Binaries/Win64',
      'Binaries/Win64/Data',
    ]);
    expect(before.files).toEqual({
      'Mesh.uplugin': sha256('{}'),
      'uapkg.json': sha256(await readFile(join(source, 'uapkg.json'), 'utf8')),
      [sdk]: sha256(sdk),
      [support]: sha256(support),
      [standard]: sha256(standard),
    });
    await put(sdk, 'v2');
    expect((await pluginMountInputs(source)).files[sdk]).toBe(sha256('v2'));
    expect(await integrity()).toBe(locked);
  });

  it('keeps platform roots and platform SDK paths physical', async () => {
    const basePath = 'Platforms/Win64/';
    const sdk = basePath + 'Binaries/My SDK.dll';
    await declare(sdk);
    await put(sdk);
    await put(basePath + 'Mesh_Win64.uplugin', '{}');
    await put(basePath + 'Source/Platform.cpp');
    await put(basePath + 'Binaries/UnrealEditor.modules');
    await put(basePath + 'Intermediate/build.tmp');
    const plan = await pluginMountInputs(source);
    expect(plan.directories).toEqual(['Platforms', 'Platforms/Win64', 'Platforms/Win64/Binaries']);
    expect(plan.links).toEqual(['Platforms/Win64/Source']);
    expect(Object.keys(plan.files).sort()).toEqual([
      'Mesh.uplugin',
      sdk,
      'Platforms/Win64/Mesh_Win64.uplugin',
      'uapkg.json',
    ]);
  });

  it('rejects missing declarations and a directory containing Unreal outputs', async () => {
    await declare('Binaries/Win64/Audio.dll');
    await expect(pluginMountInputs(source)).rejects.toThrow('Audio.dll');
    await declare('Binaries/Win64');
    await put('Binaries/Win64/Editor.modules');
    await expect(pluginMountInputs(source)).rejects.toThrow('Editor.modules');
  });

  it('distinguishes a matching precompiled-only module from an unrelated stale library', async () => {
    await put('Mesh.uplugin', JSON.stringify({ Modules: [{ Name: 'Mesh' }] }));
    await put('Binaries/Win64/UnrealEditor-Other.dll');
    await expect(pluginMountInputs(source)).resolves.toMatchObject({ links: [] });
    await put('Binaries/Win64/UnrealEditor-Mesh.dll');
    await expect(pluginMountInputs(source)).rejects.toThrow('precompiled-only');
    await put('Source/Mesh/Mesh.cpp');
    await expect(pluginMountInputs(source)).resolves.toMatchObject({ links: ['Source'] });
  });

  it.each([
    '.uapkg-mount.json',
    'Samples/Other.uplugin',
    'Extras/Engine/Intermediate/new.obj',
    'Binaries/ThirdParty/Win64/UnrealEditor-Mesh.dll',
  ])('rejects unsafe shared layouts with %s', async (path) => {
    await put(path);
    await expect(pluginMountInputs(source)).rejects.toThrow();
  });

  it.each(['Source', 'Examples/Indirect', 'Binaries/Win64', 'Binaries/ThirdParty/Redirect'])(
    'does not follow an alias at %s',
    async (path) => {
      const folder = join(source, path);
      await mkdir(dirname(folder), { recursive: true });
      await symlink(source, folder, process.platform === 'win32' ? 'junction' : 'dir');
      if (path === 'Binaries/Win64') await declare(path + '/SDK.dll');
      await expect(pluginMountInputs(source)).rejects.toThrow(path);
    },
  );
});

import { describe, expect, it } from 'vite-plus/test';
import { ManifestSchema, PublishedPluginManifestSchema } from '../src/index.ts';

const plugin = { kind: 'plugin', name: 'mesh', version: '1.2.3' };
const inputs = ['Binaries/Win64/Cloud SDK.dll', 'Binaries/Linux/SDK', 'Platforms/Win64/Binaries/x64/SDK.dll'];

describe('plugin SDK declarations', () => {
  it('keeps authored input names when reading a checkout or a published plugin', () => {
    const manifest = { ...plugin, mount: { inputs } };
    expect(ManifestSchema.parse(manifest)).toEqual(manifest);
    expect(PublishedPluginManifestSchema.parse(manifest)).toEqual(manifest);
  });

  it('only accepts a mount on plugins and reports misspelled or ambiguous declarations', () => {
    for (const manifest of [
      { ...plugin, kind: 'project', mount: { inputs } },
      { ...plugin, kind: 'shard', shardType: 'embedded', mount: { inputs } },
      { ...plugin, mount: { inputs, include: [] } },
      { ...plugin, mount: { inputs: ['Binaries/Win64/SDK', 'Binaries/Win64/sdk'] } },
    ])
      expect(ManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it.each([
    '',
    'Binaries',
    'Binaries/Win64/',
    '../Binaries/SDK',
    '/Binaries/SDK',
    'Binaries/./SDK',
    'Binaries/../Source',
    'Binaries//Win64',
    'Binaries/Win64\\SDK.dll',
    'Binaries/Win64/*.dll',
    'Binaries/Win64/aux.txt',
    'Binaries/Win64/File.dll:Stream',
    'Binaries/Win64/.git',
    'Binaries/Win64/Depot. ',
    'Binaries/Win64/UnrealEditor.modules',
    'Binaries/Win64/UnrealEditor-Mesh.dll',
    'Binaries/Win64/UE4Editor-Mesh-0001.dll',
    'Binaries/Linux/libUnrealEditor-Mesh.so',
    'Binaries/Mac/UnrealGame-Mesh.dylib',
    'Binaries/Game.target',
    'Binaries/Win64/Other.uplugin',
    'Source',
    'Intermediate/SDK',
    'Platforms/../Binaries/SDK',
  ])('rejects an unsafe or generated input %s', (path) => {
    expect(ManifestSchema.safeParse({ ...plugin, mount: { inputs: [path] } }).success).toBe(false);
  });
});

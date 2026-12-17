import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { ManifestWriter, inspectShardSource, readLocalPackage, validateShardSource } from '../src/index.ts';

let root: string, shard: string;
const read = () => readLocalPackage(root, 'Counter', 'counter', 'shard');
const manifest = { kind: 'shard', name: 'counter', version: '1.0.0' };
const shared = { publicDependencyModuleNames: ['Core', 'Json'], privateDependencyModuleNames: ['Projects'] };

async function put(path: string, text: string) {
  const file = join(shard, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uapkg-shared-shard-'));
  shard = join(root, 'Counter');
  await put('uapkg.json', JSON.stringify(manifest));
  await put('include/shard.h', 'namespace UAPKG_PRIVATE {}');
  await put('shared/include/shard.h', 'namespace UAPKG_SHARED {}');
  await put('shared/src/State.cpp', '// UCLASS() is not a declaration');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('collects portable sorted runtime sources separately from private translation units and lock metadata', async () => {
  const initial = await read();
  expect(initial.sharedSources).toEqual(['shared/src/State.cpp']);
  await put('shared/src/A/State.cpp', '// another unit');
  await put('shared/src/Private.h', '// declarations');
  await put('src/State.cpp', '// private unit');
  expect(await read()).toMatchObject({
    sharedSources: ['shared/src/A/State.cpp', 'shared/src/State.cpp'],
    integrity: initial.integrity,
  });
  expect(await inspectShardSource(shard, { shared })).toEqual({
    sharedSources: ['shared/src/A/State.cpp', 'shared/src/State.cpp'],
    sharedOnly: false,
  });
  await rm(join(shard, 'shared'), { recursive: true });
  await put('shared/README.md', 'Documentation');
  expect((await read()).sharedSources).toBeUndefined();
  expect(await validateShardSource(shard)).toBeUndefined();
});

it('pins the runtime shape and module configuration while allowing edits and extra translation units', async () => {
  const mixed = await read();
  expect(mixed.sharedOnly).toBeUndefined();
  await rm(join(shard, 'include/shard.h'));
  const runtime = await read();
  expect(runtime).toMatchObject({ sharedOnly: true, sharedSources: ['shared/src/State.cpp'] });
  expect(await inspectShardSource(shard)).toEqual({ sharedOnly: true, sharedSources: ['shared/src/State.cpp'] });
  expect(runtime.integrity).not.toEqual(mixed.integrity);
  await put('uapkg.json', JSON.stringify({ ...manifest, shared }));
  const configured = await read();
  expect(configured.integrity).not.toEqual(runtime.integrity);
  expect(JSON.parse(new ManifestWriter().serialize(configured.manifest))).toEqual({ ...manifest, shared });
  await put('shared/include/shard.h', 'namespace UAPKG_SHARED { void Step(); }');
  await put('shared/src/State.cpp', '// edited');
  await put('shared/src/nested/Second.cpp', '// extra translation unit');
  expect((await read()).integrity).toEqual(configured.integrity);
  await put(
    'uapkg.json',
    JSON.stringify({ ...manifest, shared: { ...shared, privateDependencyModuleNames: ['Engine'] } }),
  );
  expect((await read()).integrity).not.toEqual(configured.integrity);
  await put('src/Private.cpp', '// private code needs a regular entry header');
  await expect(read()).rejects.toThrow('provide include/shard.h');
});

it('pins consumer imports for mixed and private checkouts and rejects them on a shared-only layout', async () => {
  const initial = await read();
  const consumer = { privateDependencyModuleNames: ['Json'] };
  await put('uapkg.json', JSON.stringify({ ...manifest, consumer }));
  const mixed = await read();
  expect(mixed.integrity).not.toBe(initial.integrity);
  expect(JSON.parse(new ManifestWriter().serialize(mixed.manifest))).toEqual({ ...manifest, consumer });
  await rm(join(shard, 'include/shard.h'));
  await expect(read()).rejects.toThrow('consumer configuration requires include/shard.h');
  await put('include/shard.h', 'namespace UAPKG_PRIVATE {}');
  await rm(join(shard, 'shared'), { recursive: true });
  expect((await read()).manifest.consumer).toEqual(consumer);
});

it('rejects shared configuration when the package has no runtime', async () => {
  await rm(join(shard, 'shared'), { recursive: true });
  await put('uapkg.json', JSON.stringify({ ...manifest, shared }));
  await expect(read()).rejects.toThrow(/shared configuration.*shared\/include\/shard.h/);
  await expect(inspectShardSource(shard, { shared })).rejects.toThrow('shared configuration');
});

it('keeps Git metadata exclusions specific to local checkouts', async () => {
  await put('.git/HEAD', 'ref: refs/heads/main');
  await expect(inspectShardSource(shard)).rejects.toThrow('Git metadata');
  expect(await inspectShardSource(shard, { local: true })).toMatchObject({ sharedSources: ['shared/src/State.cpp'] });
});

it.each([
  ['shared/include/shard.h', 'UCLASS() class UThing {};', 'reflection'],
  ['shared/include/detail/Item.inl', '#include "Thing.generated.h"', 'reflection'],
  ['shared/src/nested/State.cpp', 'IMPLEMENT_MODULE(FThing, Thing)', 'module registration'],
])('checks C++ restrictions in %s', async (file, source, issue) => {
  await put(file, source);
  await expect(read()).rejects.toThrow(issue);
  await expect(inspectShardSource(shard)).rejects.toThrow(issue);
});

it('does not follow a link inside a shared source tree', async () => {
  await symlink(root, join(shard, 'shared/src/redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(read()).rejects.toThrow('symbolic link');
  await expect(inspectShardSource(shard)).rejects.toThrow('symbolic link');
});

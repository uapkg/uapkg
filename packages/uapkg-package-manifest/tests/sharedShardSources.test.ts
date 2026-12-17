import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { ManifestWriter, inspectShardSource, readLocalPackage } from '../src/index.ts';

let root: string, shard: string;
const read = () => readLocalPackage(root, 'Counter', 'counter', 'shard');
const manifest = { kind: 'shard', shardType: 'runtime', name: 'counter', version: '1.0.0' };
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
  await put('include/shard.h', 'namespace UAPKG_RUNTIME {}');
  await put('src/State.cpp', '// UCLASS() is not a declaration');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('tracks files independently of the lock identity and pins the type and build settings', async () => {
  const initial = await read();
  expect(initial.sources).toEqual(['src/State.cpp']);
  await put('src/A/State.cpp', '// another unit');
  await put('src/Private.h', '// declarations');
  const changed = await read();
  expect(changed.integrity).toEqual(initial.integrity);
  expect(changed.sources).toEqual(['src/A/State.cpp', 'src/State.cpp']);
  await put('uapkg.json', JSON.stringify({ ...manifest, build: shared }));
  const runtime = await read();
  expect(runtime.integrity).not.toBe(initial.integrity);
  expect(JSON.parse(new ManifestWriter().serialize(runtime.manifest))).toEqual({ ...manifest, build: shared });
  await put('uapkg.json', JSON.stringify({ ...manifest, shardType: 'embedded' }));
  const embedded = await read();
  expect(embedded.integrity).not.toBe(initial.integrity);
  await put(
    'uapkg.json',
    JSON.stringify({ ...manifest, shardType: 'embedded', build: { privateDependencyModuleNames: ['Json'] } }),
  );
  expect((await read()).integrity).not.toBe(embedded.integrity);
});
it('accepts private reflected declarations on disk for runtime shards only', async () => {
  await put(
    'src/reflection.h',
    '#include "reflection.generated.h"\nUCLASS() class UThing : public UObject { GENERATED_BODY() };',
  );
  await expect(read()).resolves.toMatchObject({ manifest: { shardType: 'runtime' } });
  await expect(inspectShardSource(shard, { shardType: 'runtime' })).resolves.toEqual(['src/State.cpp']);
  await expect(inspectShardSource(shard, { shardType: 'embedded' })).rejects.toThrow('reflection');
});

it('rejects runtime packages without translation units', async () => {
  await rm(join(shard, 'src/State.cpp'));
  await expect(read()).rejects.toThrow('at least one .cpp');
});

it('keeps Git metadata exclusions specific to local checkouts', async () => {
  await put('.git/HEAD', 'ref: refs/heads/main');
  await expect(inspectShardSource(shard, { shardType: 'runtime' })).rejects.toThrow('Git metadata');
  expect(await inspectShardSource(shard, { local: true, shardType: 'runtime' })).toEqual(['src/State.cpp']);
});

it.each([
  ['include/shard.h', 'UCLASS() class UThing {};', 'reflection'],
  ['include/detail/Item.inl', '#include "Thing.generated.h"', 'reflection'],
  ['src/nested/State.cpp', 'IMPLEMENT_MODULE(FThing, Thing)', 'module registration'],
])('checks C++ restrictions in %s', async (file, source, issue) => {
  await put(file, source);
  await expect(read()).rejects.toThrow(issue);
  await expect(inspectShardSource(shard, { shardType: 'runtime' })).rejects.toThrow(issue);
});

it('does not follow a link inside a shared source tree', async () => {
  await symlink(root, join(shard, 'src/redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(read()).rejects.toThrow('symbolic link');
  await expect(inspectShardSource(shard, { shardType: 'runtime' })).rejects.toThrow('symbolic link');
});

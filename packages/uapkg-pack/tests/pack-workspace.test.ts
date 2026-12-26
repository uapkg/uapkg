import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { extract } from 'tar';
import { afterEach, expect, it } from 'vite-plus/test';
import { pack } from '../src/index.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const external = { git: 'https://example.com/mesh.git', subdirectory: 'Mesh', commit: 'a'.repeat(40) };
const registry = { version: '^1.4.0', registry: 'studio' };
const catalog = { mesh: external, '@game/recipes': 'workspace:~', test: registry };
const defaults = { kind: 'plugin', name: 'inventory', version: '1.1.0' };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'uapkg-member-pack-'));
  roots.push(root);
  function write(path: string, value: unknown) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  write('uapkg.json', {
    kind: 'project',
    name: 'game',
    version: '1.0.0',
    workspaces: ['Plugins/*', 'Shards/*', 'Source/*'],
    catalog,
    catalogs: { legacy: { counter: '^1' } },
  });
  write('Plugins/Recipes/uapkg.json', { ...defaults, name: '@game/recipes', version: '2.2.0' });
  write('Plugins/Recipes/Recipes.uplugin', {});
  write('Plugins/Inventory/Inventory.uplugin', {});
  write('Plugins/Inventory/Source/Inventory.cpp', '// Inventory');
  write('Shards/Common/uapkg.json', {
    kind: 'shard',
    shardType: 'embedded',
    name: 'common',
    version: '3.1.0',
    build: { privateShards: ['counter'] },
    dependencies: { counter: 'catalog:legacy' },
  });
  write('Shards/Common/include/shard.h', 'namespace UAPKG_EMBEDDED {}');
  const cwd = join(root, 'Plugins/Inventory');
  const outFile = join(root, 'package.tgz');
  const unpack = async () => {
    const dir = join(root, 'out');
    mkdirSync(dir, { recursive: true });
    await extract({ file: outFile, cwd: dir, strip: 1 });
    return JSON.parse(readFileSync(join(dir, 'uapkg.json'), 'utf8'));
  };
  return { root, cwd, outFile, write, unpack };
}

it('packs a deterministic portable manifest without rewriting any source declarations', async () => {
  const { cwd, outFile, write, unpack } = fixture();
  const source = {
    ...defaults,
    description: 'Ember 🔥',
    dependencies: {
      '@game/recipes': 'catalog:',
      mesh: 'catalog:',
      ordinary: { version: '^1', extra: 'keep' },
      common: 'workspace:*',
      counter: 'catalog:legacy',
      test: 'catalog:',
    },
    peerDependencies: { '@game/recipes': 'workspace:^2.1.0' },
  };
  write('Plugins/Inventory/uapkg.json', source);
  const preview = await pack({ cwd, dryRun: true, outFile });
  expect(preview).toMatchObject({ ok: true, diagnostics: [{ code: 'WORKSPACE_ROOT_SOURCE' }] });
  expect(existsSync(outFile)).toBe(false);
  const result = await pack({ cwd: join(cwd, 'Source'), outFile });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const first = readFileSync(outFile);
  expect(await unpack()).toEqual({
    ...source,
    dependencies: {
      ...source.dependencies,
      test: registry,
      '@game/recipes': '~2.2.0',
      mesh: external,
      common: '3.1.0',
      counter: '^1',
    },
    peerDependencies: { '@game/recipes': '^2.1.0' },
  });
  expect(readFileSync(outFile + '.integrity', 'utf8')).toBe(
    'size-' + first.length + '\nsha256-' + createHash('sha256').update(first).digest('hex') + '\n',
  );
  expect((await pack({ cwd, outFile })).ok).toBe(true);
  expect(readFileSync(outFile).equals(first)).toBe(true);
  expect(readFileSync(join(cwd, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(source));
});

it('preserves SDK declarations but omits nested physical mounts and rejects packing the mount itself', async () => {
  const { root, cwd, outFile, write, unpack } = fixture();
  const mount = { inputs: ['Binaries/Win64/SDK.dll'] };
  const installed = 'Plugins/Inventory/Plugins/Studio/Mounted';
  write('Plugins/Inventory/uapkg.json', { ...defaults, mount, dependencies: { common: 'workspace:*' } });
  write('Plugins/Inventory/Binaries/Win64/SDK.dll', 'author SDK');
  write(installed + '/.uapkg-mount.json', { identity: 'machine local' });
  write(installed + '/Mounted.uplugin', {});
  write(installed + '/uapkg.json', { ...defaults, name: 'mounted' });
  const result = await pack({ cwd, outFile });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  if (!result.ok) return;
  expect(await unpack()).toMatchObject({ mount, dependencies: { common: '3.1.0' } });
  expect(result.value.files).toContain('Binaries/Win64/SDK.dll');
  expect(result.value.files.some((path) => path.includes('Mounted'))).toBe(false);
  const invalid = await pack({ cwd: join(root, installed), outFile, dryRun: true });
  expect(invalid.ok).toBe(false);
  expect(JSON.stringify(invalid.diagnostics)).toContain('original checkout');
});

it('rewrites named catalog declarations inside a workspace shard', async () => {
  const { root, outFile, unpack } = fixture();
  const result = await pack({ cwd: join(root, 'Shards/Common'), outFile });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  expect((await unpack()).dependencies).toEqual({ counter: '^1' });
});

it('preserves shared module declarations when publishing a workspace runtime with workspace and catalog edges', async () => {
  const { root, outFile, unpack, write } = fixture();
  const source = {
    kind: 'shard',
    shardType: 'runtime',
    name: 'suite',
    version: '1.0.0',
    build: {
      privateShards: ['common', 'counter'],
      publicDependencyModuleNames: ['Json'],
      privateDependencyModuleNames: ['Projects'],
    },
    dependencies: { common: 'workspace:^', counter: 'catalog:legacy' },
  };
  write('Shards/Common/include/shard.h', 'namespace UAPKG_RUNTIME {}');
  write('Shards/Common/src/State.cpp', '// embedded implementation');
  write('Shards/Suite/uapkg.json', source);
  write('Shards/Suite/include/shard.h', 'namespace UAPKG_RUNTIME {}');
  write('Shards/Suite/src/Suite.cpp', '// runtime');
  const cwd = join(root, 'Shards/Suite');
  const result = await pack({ cwd, outFile });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  expect(await unpack()).toEqual({ ...source, dependencies: { common: '^3.1.0', counter: '^1' } });
  expect(JSON.parse(readFileSync(join(cwd, 'uapkg.json'), 'utf8'))).toEqual(source);
});

it('publishes aliases on portable shard declarations without editing the workspace', async () => {
  const { cwd, outFile, write, unpack } = fixture();
  const shards = {
    common: { version: 'workspace:*', alias: 'Common' },
    counter: { version: 'catalog:legacy', alias: 'Legacy' },
    mesh: { version: 'catalog:', alias: 'Meshes' },
  };
  write('Plugins/Inventory/uapkg.json', { ...defaults, dependencies: shards });
  const result = await pack({ cwd, outFile });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  expect((await unpack()).dependencies).toEqual({
    common: { version: '3.1.0', alias: 'Common' },
    counter: { version: '^1', alias: 'Legacy' },
    mesh: { ...external, alias: 'Meshes' },
  });
  expect(JSON.parse(readFileSync(join(cwd, 'uapkg.json'), 'utf8')).dependencies).toEqual(shards);
});

it.each(['plugin', 'shard'])('identifies invalid and conflicting C++ aliases before packing a %s', async (kind) => {
  const { root, outFile, write } = fixture();
  const location = kind === 'plugin' ? 'Plugins/Inventory' : 'Shards/Common';
  const cwd = join(root, location);
  const name = kind === 'plugin' ? 'inventory' : 'common';
  const check = async (alias: string) => {
    const shards = { '@org/math': { version: '^1', alias: 'math' }, utils: { version: '^2', alias } };
    write(location + '/uapkg.json', {
      ...defaults,
      kind,
      name,
      dependencies: shards,
      ...(kind === 'shard' && { shardType: 'embedded', build: { privateShards: Object.keys(shards) } }),
    });
    return pack({ cwd, outFile });
  };
  const invalid = await check('class');
  expect(invalid.ok).toBe(false);
  expect(JSON.stringify(invalid.diagnostics)).toContain('dependencies.utils.alias');
  const collision = await check('math');
  expect(collision).toMatchObject({ ok: false, diagnostics: [{ code: 'MANIFEST_INVALID' }] });
  const details = JSON.stringify(collision.diagnostics);
  for (const part of ['@org/math', 'utils', 'alias']) expect(details).toContain(part);
  expect(existsSync(outFile)).toBe(false);
  expect((await check('math_tools')).ok).toBe(true);
});

it('keeps nested workspace packages out of the parent archive', async () => {
  const { root, cwd, outFile, write, unpack } = fixture();
  write('uapkg.json', { kind: 'project', name: 'game', version: '1.0.0', workspaces: ['Plugins/**'] });
  write('Plugins/Inventory/uapkg.json', { ...defaults, dependencies: { common: 'workspace:~' } });
  write('Plugins/Inventory/Common/uapkg.json', {
    kind: 'shard',
    shardType: 'embedded',
    name: 'common',
    version: '1.2.3',
  });
  write('Plugins/Inventory/Common/include/shard.h', 'namespace UAPKG_EMBEDDED {}');
  const result = await pack({ cwd, outFile });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  expect((await unpack()).dependencies).toEqual({ common: '~1.2.3' });
  expect(existsSync(join(root, 'out/Common'))).toBe(false);
});

it('protects member and project manifests from archive and linked sidecar writes', async () => {
  const { root, cwd, outFile, write } = fixture();
  write('Plugins/Inventory/uapkg.json', { ...defaults, dependencies: { mesh: 'catalog:' } });
  const unsafe = { ok: false, diagnostics: [{ code: 'WORKSPACE_ROOT_SOURCE' }, { code: 'PACK_UNSAFE_OUTPUT' }] };
  for (const folder of [cwd, root, join(root, 'Plugins/Recipes')]) {
    const manifest = join(folder, 'uapkg.json');
    const before = readFileSync(manifest, 'utf8');
    expect(await pack({ cwd, outFile: manifest })).toMatchObject(unsafe);
    expect(readFileSync(manifest, 'utf8')).toBe(before);
  }
  const manifest = join(cwd, 'uapkg.json');
  const before = readFileSync(manifest, 'utf8');
  linkSync(manifest, outFile + '.integrity');
  expect(await pack({ cwd, outFile })).toMatchObject(unsafe);
  expect(readFileSync(manifest, 'utf8')).toBe(before);
  expect(existsSync(outFile)).toBe(false);
});

it('pins prepack Node in the project, runs in the member and expands the post-hook manifest', async () => {
  const { cwd, root, outFile, write, unpack } = fixture();
  write('Plugins/Inventory/uapkg.json', {
    ...defaults,
    lifecycle: { runtime: { node: '22' }, scripts: { prepack: 'prepare.mjs' } },
    dependencies: { mesh: 'catalog:' },
  });
  write(
    'Plugins/Inventory/prepare.mjs',
    `import fs from 'node:fs';
    import {join} from 'node:path';
    export default context => {
      fs.writeFileSync(join(context.workspaceRoot, 'observed.json'), JSON.stringify({...context, cwd:process.cwd()}));
      const manifest = JSON.parse(fs.readFileSync('uapkg.json','utf8'));
      manifest.dependencies.common = 'workspace:^';
      fs.writeFileSync('uapkg.json', JSON.stringify(manifest));
    };`,
  );
  const calls: string[][] = [];
  const resolveNode = async (selector: string, workspaceRoot: string) => {
    calls.push([selector, workspaceRoot]);
    return process.execPath;
  };
  expect((await pack({ cwd, outFile, resolveNode, dryRun: true })).ok).toBe(true);
  expect(calls).toEqual([]);
  const result = await pack({ cwd, outFile, resolveNode });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  expect(calls).toEqual([['22', realpathSync(root)]]);
  const observed = JSON.parse(readFileSync(join(root, 'observed.json'), 'utf8'));
  expect(observed.workspaceRoot).toBe(realpathSync(root));
  for (const key of ['packageRoot', 'workDir', 'cwd']) expect(realpathSync(observed[key])).toBe(realpathSync(cwd));
  expect(existsSync(join(cwd, 'uapkg.lock'))).toBe(false);
  expect(await unpack()).toMatchObject({ dependencies: { mesh: external, common: '^3.1.0' } });
  expect(JSON.parse(readFileSync(join(cwd, 'uapkg.json'), 'utf8')).dependencies).toEqual({
    mesh: 'catalog:',
    common: 'workspace:^',
  });
});

it('checks workspaces before and after prepack, with no hook in dry runs', async () => {
  const { cwd, outFile, write } = fixture();
  const hook = { lifecycle: { scripts: { prepack: 'prepare.mjs' } } };
  const invalid = { ...defaults, ...hook, dependencies: { mesh: 'catalog:missing' } };
  write(
    'Plugins/Inventory/prepare.mjs',
    `import fs from 'node:fs';
    export default () => {
      fs.writeFileSync("ran", "yes");
      fs.writeFileSync("uapkg.json",JSON.stringify(${JSON.stringify(invalid)}));
    };`,
  );
  write('Plugins/Inventory/uapkg.json', invalid);
  expect(await pack({ cwd, outFile })).toMatchObject({ ok: false, diagnostics: [{ code: 'MANIFEST_INVALID' }] });
  write('Plugins/Inventory/uapkg.json', { ...defaults, ...hook, dependencies: { mesh: 'catalog:' } });
  expect((await pack({ cwd, outFile, dryRun: true })).ok).toBe(true);
  expect(existsSync(join(cwd, 'ran'))).toBe(false);
  expect(await pack({ cwd, outFile })).toMatchObject({ ok: false, diagnostics: [{ code: 'MANIFEST_INVALID' }] });
  expect(existsSync(join(cwd, 'ran'))).toBe(true);
  expect(existsSync(outFile)).toBe(false);
});

it('rejects local sources and incompatible or unresolved workspace selectors without fallback', async () => {
  const { cwd, outFile, write } = fixture();
  for (const dependency of ['workspace:^1', 'catalog:unknown', 'local:../Recipes']) {
    write('Plugins/Inventory/uapkg.json', { ...defaults, dependencies: { '@game/recipes': dependency } });
    expect(await pack({ cwd, outFile })).toMatchObject({ ok: false, diagnostics: [{ code: 'MANIFEST_INVALID' }] });
    expect(existsSync(outFile)).toBe(false);
  }
});

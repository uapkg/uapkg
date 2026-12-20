import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extract } from 'tar';
import { describe, expect, it } from 'vite-plus/test';
import { PackService } from '../src/core/PackService.ts';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uapkg-pack-'));
}

function writeBasicPluginFixture(root: string) {
  fs.writeFileSync(path.join(root, 'uapkg.json'), '{"name":"pkg","version":"1.0.0"}\n', 'utf8');
  fs.writeFileSync(
    path.join(root, 'Plugin.uplugin'),
    '{"FileVersion":3,"Version":1,"FriendlyName":"Plugin"}\n',
    'utf8',
  );
  fs.writeFileSync(path.join(root, 'file.txt'), 'hello\n', 'utf8');
}

describe('PackService', () => {
  it('skips the navigation link even when its target is gone, while packing an authored module of the same name', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      const index = path.join(root, 'Source/UapkgIndex');
      const target = path.join(root, '.uapkg/state/UapkgIndex');
      fs.mkdirSync(path.dirname(index));
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'Generated.cpp'), '// generated');
      const link = process.platform === 'win32' ? target : path.relative(path.dirname(index), target);
      fs.symlinkSync(link, index, process.platform === 'win32' ? 'junction' : 'dir');
      const pack = async () => {
        const result = await new PackService().pack({ cwd: root, dryRun: true });
        expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
        return result.ok ? result.value.files : [];
      };
      const files = await pack();
      expect(files.some((file) => file.includes('Generated.cpp'))).toBe(false);
      const runtime = path.join(root, 'Source/UapkgShardRuntime');
      fs.mkdirSync(runtime);
      fs.writeFileSync(path.join(runtime, 'Runtime.cpp'), '// authored');
      expect(await pack()).toContain('Source/UapkgShardRuntime/Runtime.cpp');
      fs.writeFileSync(path.join(runtime, '.uapkg-generated'), 'marker');
      expect((await pack()).some((file) => file.startsWith('Source/UapkgShardRuntime/'))).toBe(false);
      fs.renameSync(target, target + '.old');
      expect(await pack()).toEqual(files);
      fs.unlinkSync(index);
      fs.mkdirSync(index);
      fs.writeFileSync(path.join(index, 'Authored.cpp'), '// user code');
      expect(await pack()).toContain('Source/UapkgIndex/Authored.cpp');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps in-tree local plugins and shards private after switching the manifest to registry versions', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      const manifest = {
        kind: 'plugin',
        name: 'pkg',
        version: '1.0.0',
        dependencies: { mesh: '^1' },
        shards: { counter: '^2' },
      };
      fs.writeFileSync(path.join(root, 'uapkg.json'), JSON.stringify(manifest));
      const local = { version: '1.0.0', registry: 'default', integrity: 'sha256:' + 'a'.repeat(64) };
      const lock = {
        lockfileVersion: 4,
        packages: { mesh: { ...local, local: './Vendor/Mesh/' }, external: { ...local, local: '../Vendor/Public' } },
        shards: {
          ['a'.repeat(64)]: { ...local, name: 'counter', local: 'Vendor/Counter' },
          ['b'.repeat(64)]: { ...local, name: 'common', path: 'Vendor/CustomShard' },
        },
      };
      fs.writeFileSync(path.join(root, 'uapkg.lock'), JSON.stringify(lock));
      for (const folder of ['Mesh', 'Counter', 'Public', 'CounterExample', 'CustomShard']) {
        const dir = path.join(root, 'Vendor', folder);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'source.h'), '// source');
      }
      const result = await new PackService().pack({ cwd: root, dryRun: true });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (!result.ok) return;
      expect(result.value.files).not.toContain('Vendor/Mesh/source.h');
      expect(result.value.files).not.toContain('Vendor/Counter/source.h');
      expect(result.value.files).not.toContain('Vendor/CustomShard/source.h');
      expect(result.value.files).toContain('Vendor/Public/source.h');
      expect(result.value.files).toContain('Vendor/CounterExample/source.h');
      expect(fs.readFileSync(path.join(root, 'Vendor/Counter/source.h'), 'utf8')).toBe('// source');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('packs source-only shards while keeping installed shards, generated rules and workstation state private', async () => {
    const root = createTempDir();
    try {
      const manifest = {
        name: 'counter',
        version: '2.0.0',
        kind: 'shard',
        shardType: 'embedded',
        build: { privateShards: ['common'] },
        shards: { common: '^1' },
      };
      const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      };
      write('uapkg.json', JSON.stringify(manifest));
      write('include/shard.h', 'namespace UAPKG_EMBEDDED { int Next(); }');
      write(
        'src/internal/Counter.cpp',
        'namespace UAPKG_EMBEDDED { int Next(){ static int value = 0; return ++value; } }',
      );
      write('LICENSE', 'License text');
      write('Plugins/uapkg/.shards/common/include/shard.h', 'do not redistribute');
      write('Plugins/uapkg/UapkgShardRules/Rules.uplugin', '{}');
      write('.uapkg/state/shards.json', '{}');
      write('.uapkg/preserved/backup/Private.uplugin', 'private backup');
      const result = await new PackService().pack({ cwd: root });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (result.ok)
        expect(result.value.files.sort((a, b) => a.localeCompare(b))).toEqual([
          'include/shard.h',
          'LICENSE',
          'src/internal/Counter.cpp',
          'uapkg.json',
        ]);
      const dry = () => new PackService().pack({ cwd: root, dryRun: true });
      for (const file of ['Invalid.uplugin', 'src/Module.Build.cs', 'Other/Forbidden.uasset', 'Counter.cpp']) {
        write(file, 'throw new Error("must not execute")');
        expect(await dry()).toMatchObject({ ok: false, diagnostics: [{ code: 'PACK_SHARD_INVALID' }] });
        fs.unlinkSync(path.join(root, file));
      }
      write('.uapkg/lifecycle/prepack.mjs', 'throw new Error("must not execute")');
      expect(await new PackService().pack({ cwd: root })).toMatchObject({
        ok: false,
        diagnostics: [{ code: 'PACK_LIFECYCLE_INVALID' }],
      });
      fs.unlinkSync(path.join(root, '.uapkg/lifecycle/prepack.mjs'));
      for (const source of [
        'UCLASS() class UCounter {};',
        'IMPLEMENT_MODULE(FMyModule, MyModule)',
        '#define OTHER "uapkg/deps/other/shard.h"\n#include OTHER',
      ]) {
        write('include/shard.h', source);
        expect(await dry()).toMatchObject({ ok: false, diagnostics: [{ code: 'PACK_SHARD_INVALID' }] });
      }
      write('include/shard.h', '// UCLASS() is not supported');
      expect((await dry()).ok).toBe(true);
      write('src/reflection.h', '#include "reflection.generated.h"\nUSTRUCT() struct FValue { GENERATED_BODY() };');
      expect(await dry()).toMatchObject({ ok: false, diagnostics: [{ code: 'PACK_SHARD_INVALID' }] });
      write(
        'uapkg.json',
        JSON.stringify({ ...manifest, experimental: { runtimeShardReflection: true }, shardType: 'runtime' }),
      );
      const reflected = await dry();
      expect(reflected.ok).toBe(true);
      if (reflected.ok) expect(reflected.value.files).toContain('src/reflection.h');
      write(
        'src/reflection/Store.h',
        '#include "../reflection.h"\n#include "Store.generated.h"\nUCLASS() class UStore { UPROPERTY() UAPKG_REFLECTED(FValue) Value; };',
      );
      expect((await dry()).ok).toBe(true);
      write('.uapkgignore', 'src/reflection.h\n');
      expect(await dry()).toMatchObject({
        ok: false,
        diagnostics: [{ code: 'EXPERIMENTAL_FEATURE_ENABLED' }, { code: 'PACK_SHARD_INVALID' }],
      });
      write('.uapkgignore', 'include/shard.h\n');
      expect(await dry()).toMatchObject({
        ok: false,
        diagnostics: [{ code: 'EXPERIMENTAL_FEATURE_ENABLED' }, { code: 'PACK_SHARD_INVALID' }],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['embedded', 'runtime'])(
    'packs %s sources and build settings without generated outputs',
    async (shardType) => {
      const root = createTempDir();
      const unpacked = createTempDir();
      try {
        const manifest = {
          name: 'counter',
          version: '1.0.0',
          kind: 'shard',
          shardType,
          build:
            shardType === 'runtime'
              ? {
                  privateShards: ['common'],
                  publicDependencyModuleNames: ['Json'],
                  privateDependencyModuleNames: ['Projects'],
                }
              : { privateShards: ['common'], dynamicallyLoadedModuleNames: ['ImageWrapper'] },
          shards: { common: '^1' },
        };
        const ns = shardType === 'runtime' ? 'UAPKG_RUNTIME' : 'UAPKG_EMBEDDED';
        const files: Record<string, string> = {
          'uapkg.json': JSON.stringify(manifest),
          'include/shard.h': `namespace ${ns} { ${shardType === 'runtime' ? 'UAPKG_EXPORT ' : ''}int Step(); }`,
          'src/nested/State.cpp': `namespace ${ns} { int Step(){return deps::pkg::common::Step();} }`,
        };
        const generated = {
          'Source/UapkgShardRuntime/.uapkg-generated': '{}',
          'Source/UapkgShardRuntime/UapkgRt_0123456789abcdef/Generated.Build.cs': 'generated rules',
          'Plugins/uapkg/.shards/common/shared/src/Other.cpp': 'do not redistribute',
          '.uapkg/state/shards/bindings.json': '{}',
          '.uapkg/bindings/shards/bindings.json': '{}',
          '.uapkg/vendor.json': '{}',
        };
        for (const [file, text] of Object.entries({ ...files, ...generated })) {
          fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          fs.writeFileSync(path.join(root, file), text);
        }
        const result = await new PackService().pack({ cwd: root });
        expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
        if (!result.ok) return;
        expect([...result.value.files].sort()).toEqual(Object.keys(files).sort());
        await extract({ file: result.value.archivePath, cwd: unpacked, strip: 1 });
        for (const [file, text] of Object.entries(files))
          expect(fs.readFileSync(path.join(unpacked, file), 'utf8')).toBe(text);
        for (const file of Object.keys(generated)) expect(fs.existsSync(path.join(unpacked, file))).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(unpacked, { recursive: true, force: true });
      }
    },
  );

  it('requires a runtime entry header and translation unit in the archive and validates C++', async () => {
    const root = createTempDir();
    try {
      const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      };
      write('uapkg.json', JSON.stringify({ name: 'counter', kind: 'shard', shardType: 'runtime', version: '1.0.0' }));
      write('include/shard.h', 'namespace UAPKG_RUNTIME {}');
      write('src/State.cpp', 'IMPLEMENT_MODULE(FThing, Thing)');
      const pack = () => new PackService().pack({ cwd: root, dryRun: true });
      expect(await pack()).toMatchObject({ ok: false, diagnostics: [{ code: 'PACK_SHARD_INVALID' }] });
      write('src/State.cpp', '// state');
      expect(await pack()).toMatchObject({ ok: true });
      for (const ignored of ['include/shard.h', 'src/']) {
        write('.uapkgignore', ignored + '\n');
        expect(await pack()).toMatchObject({ ok: false, diagnostics: [{ code: 'PACK_SHARD_INVALID' }] });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects authored local declarations and unknown kinds before executing prepack', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      for (const fields of [
        { shards: { common: 'local:../Common' } },
        { dependencies: { mesh: { local: '../Mesh' } } },
        { kind: 'other' },
      ]) {
        fs.writeFileSync(
          path.join(root, 'uapkg.json'),
          JSON.stringify({ name: 'plugin', version: '1.0.0', ...fields }),
        );
        expect(await new PackService().pack({ cwd: root })).toMatchObject({
          ok: false,
          diagnostics: [{ code: 'MANIFEST_INVALID' }],
        });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('includes inert patch examples while rejecting project declarations from plugins', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      fs.writeFileSync(path.join(root, 'example.patch'), 'Documented example');
      const pack = () => new PackService().pack({ cwd: root, dryRun: true });
      const plain = await pack();
      expect(plain.ok && plain.value.files).toContain('example.patch');
      for (const fields of [
        { patchedDependencies: {} },
        { patchedDependencies: null },
        { dependencies: { mesh: { version: '*', local: '../Mesh' } } },
      ]) {
        fs.writeFileSync(path.join(root, 'uapkg.json'), JSON.stringify({ name: 'pkg', version: '1.0.0', ...fields }));
        const result = await pack();
        expect(result).toMatchObject({
          ok: false,
          diagnostics: [
            {
              code: 'MANIFEST_INVALID',
              data: {
                issues: [
                  expect.stringContaining(
                    'dependencies' in fields
                      ? 'Distributed packages cannot use local dependencies'
                      : "Move patchedDependencies to the project's uapkg.json",
                  ),
                ],
              },
            },
          ],
        });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(['before', 'after'] as const)('rejects plugin overrides %s prepack', async (stage) => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      const manifest = {
        name: 'pkg',
        version: '1.0.0',
        lifecycle: { scripts: { prepack: 'prepare.mjs' } },
      };
      const invalid = { ...manifest, overrides: { shared: '2.0.0' } };
      fs.writeFileSync(path.join(root, 'uapkg.json'), JSON.stringify(stage === 'before' ? invalid : manifest));
      fs.writeFileSync(
        path.join(root, 'prepare.mjs'),
        `import fs from 'node:fs';
         export default () => {
           fs.writeFileSync('hook-ran.txt', 'yes');
           fs.writeFileSync('uapkg.json', JSON.stringify(${JSON.stringify(invalid)}));
         };`,
      );
      const archive = path.join(root, 'pkg.tgz');
      const result = await new PackService().pack({ cwd: root, outFile: archive });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toMatchObject([
        { code: 'MANIFEST_INVALID', data: { issues: ['overrides: Overrides are not allowed in plugin manifests'] } },
      ]);
      expect(fs.existsSync(path.join(root, 'hook-ran.txt'))).toBe(stage === 'after');
      expect(fs.existsSync(archive)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ships an explicit override and imported helpers under one prefix for a scoped release', async () => {
    const root = createTempDir(),
      unpacked = createTempDir();
    try {
      writeBasicPluginFixture(root);
      fs.mkdirSync(path.join(root, '.uapkg/author'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'uapkg.json'),
        JSON.stringify({
          name: '@scope/tool',
          version: '1.0.0',
          integration: { entry: '.uapkg/author/entry.mjs' },
        }),
      );
      fs.writeFileSync(path.join(root, '.uapkg/integration.js'), 'throw new Error("inactive conventional entry")');
      fs.writeFileSync(path.join(root, '.uapkg/integration.ts'), 'not valid TypeScript (');
      fs.writeFileSync(path.join(root, '.uapkg/author/helper.ts'), 'export const number: number = 7;');
      fs.writeFileSync(
        path.join(root, '.uapkg/author/entry.mjs'),
        "import {number} from './helper.ts'; export default {number};",
      );
      const result = await new PackService().pack({ cwd: root });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (!result.ok) return;
      await extract({ file: result.value.archivePath, cwd: unpacked, strip: 1 });
      expect(JSON.parse(fs.readFileSync(path.join(unpacked, 'uapkg.json'), 'utf8')).name).toBe('@scope/tool');
      expect(fs.readdirSync(path.join(unpacked, '.uapkg/author')).sort()).toEqual(['entry.mjs', 'helper.ts']);
      expect(fs.existsSync(path.join(unpacked, '.uapkg/integration.ts'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(unpacked, { recursive: true, force: true });
    }
  });
  it('excludes project state even from declared lifecycle inputs', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      fs.mkdirSync(path.join(root, '.uapkg/state'), { recursive: true });
      fs.writeFileSync(path.join(root, '.uapkg/state/integration-transaction.json'), '{}');
      fs.writeFileSync(
        path.join(root, '.uapkg/integration.mjs'),
        "import journal from './state/integration-transaction.json'; export default { journal };",
      );
      expect(await new PackService().pack({ cwd: root, dryRun: true })).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: 'PACK_LIFECYCLE_INVALID',
            message: expect.stringContaining('.uapkg/state/integration-transaction.json'),
          },
        ],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('provisions an explicit runtime only for an executing prepack, and reports a failed prepack before writing', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      fs.writeFileSync(
        path.join(root, 'uapkg.json'),
        JSON.stringify({
          name: 'pkg',
          version: '1.0.0',
          lifecycle: { runtime: { node: '22' }, scripts: { prepack: 'prepare.mjs' } },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'prepare.mjs'),
        "export default () => { throw new Error('cannot prepare fixture'); };",
      );
      const resolved: string[] = [];
      const options = {
        cwd: root,
        resolveNode: async (selector: string, cwd: string) => {
          expect(cwd).toBe(root);
          resolved.push(selector);
          return process.execPath;
        },
      };
      expect((await new PackService().pack({ ...options, dryRun: true })).ok).toBe(true);
      expect((await new PackService().pack({ ...options, ignoreScripts: true })).ok).toBe(true);
      expect(resolved).toEqual([]);
      const output = path.join(root, 'failed-package.tgz');
      const failed = await new PackService().pack({ ...options, outFile: output });
      expect(failed.ok).toBe(false);
      expect(failed.diagnostics[0].message).toContain('cannot prepare fixture');
      expect(fs.existsSync(output)).toBe(false);
      expect(resolved).toEqual(['22']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('excludes managed dependencies and explicit Git destinations while keeping unrelated plugin files', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      fs.writeFileSync(
        path.join(root, 'uapkg.json'),
        JSON.stringify({
          name: 'pkg',
          version: '1.0.0',
          dependencies: { mesh: '*' },
          devDependencies: { '@studio/tests': '*' },
          peerDependencies: { tools: '*' },
        }),
      );
      const git = {
        url: 'https://example.test/art.git',
        commit: 'a'.repeat(40),
        subdirectory: 'Plugins/Art',
        path: 'Plugins/Vendor/Art',
      };
      const art = { registry: 'default', version: '1.0.0', integrity: 'sha256:' + 'b'.repeat(64), git };
      fs.writeFileSync(path.join(root, 'uapkg.lock'), JSON.stringify({ lockfileVersion: 1, packages: { art } }));
      const installed = ['Plugins/uapkg/mesh', 'Plugins/uapkg/@studio/tests', 'Plugins/uapkg/tools', git.path];
      for (const dir of [...installed, 'Plugins/mesh', git.subdirectory]) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        fs.writeFileSync(path.join(root, dir, 'file.txt'), 'example');
      }
      const result = await new PackService().pack({ cwd: root, dryRun: true });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (!result.ok) return;
      expect(result.value.files).toContain('Plugins/mesh/file.txt');
      expect(result.value.files).toContain('Plugins/Art/file.txt');
      for (const dir of installed) expect(result.value.files).not.toContain(dir + '/file.txt');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('runs prepack before selection, ships lifecycle helpers and excludes dependencies and ownership records', async () => {
    const root = createTempDir();
    try {
      writeBasicPluginFixture(root);
      fs.mkdirSync(path.join(root, '.uapkg/lifecycle'), { recursive: true });
      fs.mkdirSync(path.join(root, 'Plugins/uapkg/nested'), { recursive: true });
      fs.writeFileSync(path.join(root, 'uapkg.lock'), JSON.stringify({ packages: { nested: {} } }));
      fs.writeFileSync(path.join(root, 'Plugins/uapkg/nested/Nested.uplugin'), '{}');
      fs.writeFileSync(path.join(root, '.uapkg/integration-ownership.json'), '{}');
      fs.writeFileSync(path.join(root, '.uapkg/config.json'), '{}');
      fs.writeFileSync(path.join(root, '.uapkg/helper.ts'), 'export const value: number = 3;');
      fs.writeFileSync(
        path.join(root, '.uapkg/integration.mjs'),
        "import {value} from './helper.ts'; export default {value};",
      );
      fs.writeFileSync(
        path.join(root, '.uapkg/lifecycle/prepack.ts'),
        "import fs from 'node:fs'; export default () => fs.appendFileSync('generated.txt','x');",
      );
      const preview = await new PackService().pack({ cwd: root, dryRun: true });
      expect(preview.ok).toBe(true);
      expect(fs.existsSync(path.join(root, 'generated.txt'))).toBe(false);
      const result = await new PackService().pack({ cwd: root });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (!result.ok) return;
      expect(result.value.files).toEqual(
        expect.arrayContaining(['.uapkg/helper.ts', '.uapkg/integration.mjs', 'generated.txt']),
      );
      expect(result.value.files).not.toContain('Plugins/uapkg/nested/Nested.uplugin');
      expect(result.value.files).not.toContain('.uapkg/integration-ownership.json');
      expect(result.value.files).not.toContain('.uapkg/config.json');
      expect(fs.readFileSync(path.join(root, 'generated.txt'), 'utf8')).toBe('x');
      fs.unlinkSync(path.join(root, 'Plugin.uplugin'));
      expect((await new PackService().pack({ cwd: root, dryRun: true })).ok).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('creates archive and integrity file', async () => {
    const root = createTempDir();
    writeBasicPluginFixture(root);

    const result = await new PackService().pack({ cwd: root });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fs.existsSync(result.value.archivePath)).toBe(true);
    expect(result.value.integrityPath).toBeDefined();
    expect(result.value.integrityPath ? fs.existsSync(result.value.integrityPath) : false).toBe(true);
    expect(result.value.files).toContain('uapkg.json');
    expect(result.value.files).toContain('file.txt');
  });

  it('supports dry-run without writing archive', async () => {
    const root = createTempDir();
    writeBasicPluginFixture(root);

    const outFile = 'custom.tgz';
    const result = await new PackService().pack({ cwd: root, dryRun: true, outFile });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.dryRun).toBe(true);
    expect(fs.existsSync(path.join(root, outFile))).toBe(false);
  });
});

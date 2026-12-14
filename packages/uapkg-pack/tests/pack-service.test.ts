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
                      ? 'overrides.<package>.local'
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

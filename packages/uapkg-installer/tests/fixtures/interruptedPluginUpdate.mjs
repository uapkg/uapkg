import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';

// Exercise this checkout directly, including on CI before any workspace package is built.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@uapkg/')) {
      const source = new URL('../../../uapkg-' + specifier.slice('@uapkg/'.length) + '/src/index.ts', import.meta.url);
      return { url: source.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { installedReceiptPath } = await import('@uapkg/common');
const { changePluginTree, packageFiles } = await import('../../src/core/ManagedPluginTree.ts');
const { recoverPluginTransactions } = await import('../../src/core/PluginTransaction.ts');

const [workspace, action, boundary] = process.argv.slice(2);
const target = join(workspace, 'installed');
const source = join(workspace, 'source');
const packageName = 'mesh';
const path = installedReceiptPath(workspace, packageName);
const context = { workspace, packageName };
const stored = () => readFile(path, 'utf8').then(JSON.parse);
async function pause(message) {
  process.send(message);
  await new Promise(() => setInterval(() => {}, 60000));
}
async function record(version, files) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path + '.pending', JSON.stringify({ packageName, installedPath: target, version, files }));
  await rename(path + '.pending', path);
}
if (boundary === 'no-hard-links') {
  const copy = fs.copyFile;
  fs.copyFile = async (from, to, flags) => {
    assert.equal(
      basename(to).startsWith('.uapkg-publish-'),
      false,
      'Same-volume publication must stage in the transaction directory',
    );
    return copy(from, to, flags);
  };
  fs.link = async () => {
    throw Object.assign(new Error('Hard links are unavailable on this volume'), { code: 'EPERM' });
  };
  syncBuiltinESMExports();
}
if (action === 'interrupt') {
  const original = await packageFiles(target);
  await record('old', original);
  await writeFile(join(target, 'artist.txt'), 'work in progress');
  if (boundary === 'cross-volume-copy') {
    const link = fs.link;
    const copy = fs.copyFile;
    fs.link = async (from, to) => {
      if (basename(from).startsWith('new-') && basename(to) === 'mesh.cpp')
        throw Object.assign(new Error('different volumes'), { code: 'EXDEV' });
      return link(from, to);
    };
    fs.copyFile = async (from, to, flags) => {
      if (basename(to).startsWith('.uapkg-publish-')) {
        await writeFile(to, 'partial', { flag: 'wx' });
        await pause('copy-in-progress');
      }
      return copy(from, to, flags);
    };
    syncBuiltinESMExports();
  }
  await changePluginTree(
    target,
    original,
    source,
    async (files) => {
      if (boundary === 'after-receipt') await record('new', files);
      await pause('live-files-replaced');
    },
    undefined,
    context,
  );
} else {
  await recoverPluginTransactions(workspace);
  const expected = boundary === 'after-receipt' ? 'new' : 'old';
  assert.equal((await stored()).version, expected);
  assert.equal(await readFile(join(target, 'mesh.cpp'), 'utf8'), expected);
  assert.equal(await readFile(join(target, 'artist.txt'), 'utf8'), 'latest user edit');
  if (expected === 'old')
    await changePluginTree(target, (await stored()).files, source, (files) => record('new', files), undefined, context);
}

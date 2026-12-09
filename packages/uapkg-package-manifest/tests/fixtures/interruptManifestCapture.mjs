import { registerHooks } from 'node:module';

// Use this checkout before workspace packages have been built.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@uapkg/')) {
      const source = new URL('../../../uapkg-' + specifier.slice('@uapkg/'.length) + '/src/index.ts', import.meta.url);
      return { url: source.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { ManifestInstallWriter } = await import('../../src/io/ManifestInstallWriter.ts');
await new ManifestInstallWriter().writeCapture(
  process.argv[2],
  [{ name: 'uapkg.json', expected: process.argv[3], contents: 'incomplete project' }],
  () => process.exit(73),
);

import { DiagnosticBag } from '@uapkg/diagnostics';
import { DependencySchema, ManifestSchema } from '@uapkg/package-manifest-schema';
import { describe, expect, it } from 'vite-plus/test';
import { InstallPathResolver } from '../src/index.ts';

describe('InstallPathResolver', () => {
  const resolver = new InstallPathResolver();
  const project = ManifestSchema.parse({ kind: 'project', name: 'game', version: '1.0.0' });
  const plugin = ManifestSchema.parse({ kind: 'plugin', name: 'inventory', version: '1.0.0' });

  it('keeps scoped names under the lowercase default directory', () => {
    const result = resolver.resolve(project, '@studio/mesh', DependencySchema.parse('*'), new DiagnosticBag());
    expect(result).toEqual({ name: '@studio/mesh', path: 'Plugins/uapkg/@studio/mesh', overridden: false });
  });

  it('gives the project override priority over the dependency path', () => {
    const dependency = DependencySchema.parse({ version: '*', path: 'Plugins/mesh' });
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { mesh: dependency },
      overrides: { mesh: { version: '*', path: 'Plugins/GameFeatures/Mesh' } },
    });
    const result = resolver.resolve(manifest, 'mesh', dependency, new DiagnosticBag());
    expect(result.path).toBe('Plugins/GameFeatures/Mesh');
  });

  it('uses only the winning selector path before the direct project path', () => {
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { mesh: { version: '*', path: 'Plugins/Declared/Mesh' } },
      overrides: {
        mesh: { version: '*', path: 'Plugins/Default/Mesh' },
        'mesh@^2': { version: '2.1.0', path: 'Plugins/Version2/Mesh' },
        'mesh@2.0.0': '2.0.1',
      },
    });
    expect(InstallPathResolver.projectPathFor(manifest, 'mesh', 'mesh@^2')).toBe('Plugins/Version2/Mesh');
    expect(InstallPathResolver.projectPathFor(manifest, 'mesh', 'mesh@2.0.0')).toBe('Plugins/Declared/Mesh');
  });

  it('honors an explicit flat path only when declared by the project', () => {
    const dependency = DependencySchema.parse({ version: '*', path: 'Plugins/mesh' });
    const bag = new DiagnosticBag();
    expect(resolver.resolve(project, 'mesh', dependency, bag).path).toBe('Plugins/mesh');
    expect(bag.length).toBe(0);
    expect(resolver.resolve(plugin, 'mesh', dependency, bag).path).toBe('Plugins/uapkg/mesh');
    expect(bag.all()).toMatchObject([
      {
        code: 'SAFETY_PATH_NOT_PROJECT_MANIFEST',
        data: { requestedPath: 'Plugins/mesh', fallbackPath: 'Plugins/uapkg/mesh' },
      },
    ]);
  });
});

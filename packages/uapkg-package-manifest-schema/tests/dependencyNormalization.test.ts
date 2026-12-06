import { describe, expect, it } from 'vite-plus/test';
import {
  DependencySchema,
  LockfileSchema,
  ManifestSchema,
  PluginOverridesSchema,
  normalizeDependencyDeclaration,
  toDependencyDeclaration,
} from '../src/index.ts';

describe('dependency overrides', () => {
  const metadata = { name: 'mesh', version: '1.0.0' };

  it('accepts overrides in the root project', () => {
    const manifest = { ...metadata, kind: 'project', overrides: { shared: '1.0.0' } };
    expect(ManifestSchema.parse(manifest).overrides).toEqual({ shared: { version: '1.0.0' } });
  });

  it('rejects any defined overrides field in a plugin', () => {
    for (const overrides of [null, false, 0, '', [], {}, { shared: '1.0.0' }]) {
      const manifest = { ...metadata, kind: 'plugin', overrides };
      for (const schema of [PluginOverridesSchema, ManifestSchema]) {
        const result = schema.safeParse(manifest);
        expect(result.success).toBe(false);
        expect(result.error?.issues).toMatchObject([
          { path: ['overrides'], message: 'Overrides are not allowed in plugin manifests' },
        ]);
      }
    }
  });
});

describe('dependency registry normalization', () => {
  it('normalizes string shorthand to an inherited (absent) registry', () => {
    const parsed = DependencySchema.parse('^1.2.0');
    expect(parsed).toEqual({ version: '^1.2.0' });
    expect('registry' in parsed).toBe(false);
  });

  it('normalizes explicit "default" to absence', () => {
    const parsed = DependencySchema.parse({ version: '^1.2.0', registry: 'default' });
    expect(parsed).toEqual({ version: '^1.2.0' });
  });

  it('preserves an explicit non-default registry alias', () => {
    const parsed = DependencySchema.parse({ version: '^1.2.0', registry: 'internal' });
    expect(parsed).toEqual({ version: '^1.2.0', registry: 'internal' });
  });

  it('round-trips to the short form for inherited registries', () => {
    expect(toDependencyDeclaration(normalizeDependencyDeclaration('^1.2.0' as never))).toBe('^1.2.0');
    expect(toDependencyDeclaration({ version: '^1.2.0', registry: 'default' } as never)).toBe('^1.2.0');
  });

  it('keeps long form when a named registry or path is present', () => {
    expect(toDependencyDeclaration({ version: '^1.2.0', registry: 'internal' } as never)).toEqual({
      version: '^1.2.0',
      registry: 'internal',
      path: undefined,
    });
  });
});

describe('LockfileSchema version dispatch', () => {
  const entry = {
    version: '1.0.0',
    registry: 'default',
    integrity: `sha256:${'a'.repeat(64)}`,
    gitTree: 'b'.repeat(40),
  };

  it('preserves registry and Git entries and lifecycle pins in the one supported format', () => {
    const lock = {
      lockfileVersion: 1,
      packages: {
        foo: entry,
        widget: {
          ...entry,
          git: {
            url: 'https://example.test/widget.git',
            branch: 'main',
            subdirectory: 'Plugins/Widget',
            commit: 'c'.repeat(40),
            plain: true,
            descriptor: 'Widget',
            path: 'Plugins/Widget',
          },
          dependencies: { foo: '1.0.0' },
        },
        pinned: {
          ...entry,
          git: { url: 'https://example.test/pinned.git', requestedCommit: 'd'.repeat(40), commit: 'd'.repeat(40) },
        },
      },
      lifecycleRuntimes: { node: { '22': '22.9.0' } },
    };
    expect(LockfileSchema.parse(JSON.parse(JSON.stringify(lock)))).toEqual(lock);
    expect(LockfileSchema.safeParse({ ...lock, lockfileVersion: 2 }).success).toBe(false);
  });

  it.each([0, 2, 3, 99])('fails closed for unsupported version %s', (version) => {
    expect(LockfileSchema.safeParse({ lockfileVersion: version, packages: {} }).success).toBe(false);
  });

  it('keeps strict Git field and reference validation in version 1', () => {
    const git = { url: 'https://example.test/widget.git', commit: 'c'.repeat(40) };
    const accepts = (source: unknown) =>
      LockfileSchema.safeParse({ lockfileVersion: 1, packages: { widget: { ...entry, git: source } } }).success;
    expect(accepts({ ...git, unsupported: true })).toBe(false);
    expect(accepts({ ...git, commit: 'not-a-commit' })).toBe(false);
    expect(accepts({ ...git, branch: 'main', requestedCommit: 'd'.repeat(40) })).toBe(false);
    expect(accepts({ ...git, subdirectory: '../outside' })).toBe(false);
  });
});

describe('manifest unknown-member preservation', () => {
  it('preserves unknown top-level members through parsing', () => {
    const parsed = ManifestSchema.parse({
      name: 'my-plugin',
      version: '1.0.0',
      kind: 'plugin',
      futureField: { nested: true },
    });
    expect((parsed as Record<string, unknown>).futureField).toEqual({ nested: true });
  });
});

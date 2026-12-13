import { describe, expect, it } from 'vite-plus/test';
import { ManifestSchema } from '../src/index.ts';

const base = { name: 'inventory', version: '1.0.0' };

describe('manifest scripts', () => {
  it.each(['project', 'plugin'])('keeps named commands separate from %s lifecycle entries', (kind) => {
    const scripts = { 'test:inventory': 'node test.mjs', prepack: 'python prepare.py' };
    const lifecycle = { scripts: { prepack: './prepare.mjs' } };
    expect(ManifestSchema.parse({ ...base, kind, scripts, lifecycle })).toMatchObject({ scripts, lifecycle });
    expect(ManifestSchema.safeParse({ ...base, kind, lifecycle: { scripts } }).success).toBe(false);
  });

  it('requires a map of nonempty commands', () => {
    for (const scripts of [
      null,
      [],
      'node test.mjs',
      { test: true },
      { test: '' },
      { test: '   ' },
      { '': 'node' },
      { ' ': 'node' },
    ]) {
      expect(ManifestSchema.safeParse({ ...base, kind: 'project', scripts }).success, JSON.stringify(scripts)).toBe(
        false,
      );
    }
  });
});

import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vite-plus/test';

/** Assert a physical plugin root with the canonical developer input location recorded. */
export async function expectPluginMount(root: string, source: string, kind: 'local' | 'link' = 'link') {
  expect((await lstat(root)).isDirectory()).toBe(true);
  const actual = await realpath(root);
  const checkout = await realpath(source);
  expect(actual).not.toBe(checkout);
  const marker = JSON.parse(await readFile(join(root, '.uapkg-mount.json'), 'utf8'));
  expect(marker).toMatchObject({ source: checkout, destination: actual, kind });
  for (const [key, value] of Object.entries(marker.links as Record<string, { target: string }>)) {
    expect(await realpath(join(root, key))).toBe(value.target);
    expect(value.target).toBe(join(checkout, key));
  }
}

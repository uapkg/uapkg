import { expect, it } from 'vite-plus/test';
import { PackageNameSchema } from '@uapkg/common-schema';
import { WhyGraph, type PackageNode, type ResolvedGraph } from '../src/index.ts';

function graph() {
  const nodes = new Map<string, PackageNode>();
  function plugin(name: string, children: PackageNode[] = []) {
    const node: PackageNode = {
      name,
      version: '1.0.0',
      registry: 'default',
      integrity: '',
      dependencies: new Map(children.map((child) => [child.name, child])),
    };
    nodes.set(name, node);
    return node;
  }

  function explain(roots: PackageNode[], name = 'leaf') {
    const resolved: ResolvedGraph = { roots, nodes, heldBack: [] };
    return new WhyGraph().explain(resolved, PackageNameSchema.parse(name));
  }
  return { plugin, explain };
}

it('counts more than 2^53 paths through a compact graph without enumerating them', () => {
  const { plugin, explain } = graph();
  let roots = [plugin('leaf')];
  for (let i = 0; i < 64; i++) roots = [plugin('left' + i, roots), plugin('right' + i, roots)];

  const result = explain(roots);
  expect(result).toMatchObject({ totalPaths: '18446744073709551616', truncated: true, foundAsRoot: false });
  expect(result.paths).toHaveLength(50);
  expect(new Set(result.paths.map(({ path }) => path.map((entry) => entry.id).join('/'))).size).toBe(50);
  expect(result.paths.every(({ path }) => path.length === 65 && path.at(-1)?.id === 'leaf')).toBe(true);
  expect(explain(roots, 'missing')).toMatchObject({ totalPaths: '0', truncated: false, paths: [] });
});

it('reconstructs long chains without depending on the JavaScript call stack', () => {
  const { plugin, explain } = graph();
  let root = plugin('leaf');
  for (let i = 0; i < 10000; i++) root = plugin('parent' + i, [root]);
  const result = explain([root]);
  expect(result.totalPaths).toBe('1');
  expect(result.paths[0]?.path).toHaveLength(10001);
  expect(result.paths[0]?.path[0]?.name).toBe(root.name);
});

it('counts direct and indirect roots once each and excludes unreachable parents', () => {
  const { plugin, explain } = graph();
  const leaf = plugin('leaf');
  const shared = plugin('shared', [leaf]);
  plugin('unreachable', [shared]);
  const roots = [leaf, shared, plugin('top', [shared])];
  const result = explain(roots);
  expect(result).toMatchObject({ totalPaths: '3', truncated: false, foundAsRoot: true });
  expect(result.paths.map(({ path }) => path.map((entry) => entry.name))).toEqual([
    ['leaf'],
    ['shared', 'leaf'],
    ['top', 'shared', 'leaf'],
  ]);
  expect(explain(roots, 'unreachable').paths).toEqual([]);
});

it.each([49, 50, 51])('reports truncation accurately for %i dependency paths', (count) => {
  const { plugin, explain } = graph();
  const leaf = plugin('leaf');
  const roots = Array.from({ length: count }, (_, i) => plugin('parent' + i, [leaf]));
  const result = explain(roots);
  expect(result.totalPaths).toBe(String(count));
  expect(result.paths).toHaveLength(Math.min(50, count));
  expect(result.truncated).toBe(count > 50);
});

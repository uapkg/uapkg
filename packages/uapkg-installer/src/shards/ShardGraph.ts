import { checkShardNamespaces } from '@uapkg/package-manifest';
import type { ShardBindingNode, ShardConsumer } from '#installer/shards/ShardBindings.ts';
import { runtimeKey, token } from '#installer/shards/ShardCpp.ts';
import { runtimeImports } from '#installer/shards/ShardRuntime.ts';

type Nodes = Readonly<Record<string, ShardBindingNode>>;

/** Keep only direct edges. Caching every node's descendants makes a long chain quadratic. */
export function shardGraph(consumers: readonly ShardConsumer[], nodes: Nodes) {
  const keys = new Map<string, string>();
  const used = new Set<string>();
  const runtimes = new Set<string>();
  function edges(owner: ShardConsumer) {
    checkShardNamespaces(owner.directory, Object.keys(owner.shards), owner.cppAliases);
    const children = Object.entries(owner.shards).sort(([a], [b]) => a.localeCompare(b, 'en'));
    for (const [name, id] of children) {
      if (!Object.hasOwn(nodes, id) || nodes[id].name !== name) throw new Error('Missing shard binding for ' + name);
      if (!keys.has(id)) {
        const key = token(id);
        if (used.has(key)) throw new Error('Conflicting shard binding identity: ' + key);
        used.add(key);
        keys.set(id, key);
      }
    }
    return children;
  }
  const direct = consumers.map((consumer) => edges(consumer));
  const bindings: Record<
    string,
    {
      version: string;
      sharedOnly?: true;
      aliases?: string[];
      dependencies: string[];
      modules?: string[];
      conditions?: NonNullable<ShardBindingNode['shared']>['conditions'];
      consumer?: ShardBindingNode['consumer'];
    }
  > = {};
  const visiting = new Set<string>();
  const pending = [...keys.keys()].map((id) => ({ id, finish: false }));
  while (pending.length) {
    const { id, finish } = pending.pop()!;
    const node = nodes[id];
    const key = keys.get(id)!;
    if (finish) {
      visiting.delete(id);
      continue;
    }
    if (visiting.has(id)) throw new Error('Circular shard dependency at ' + node.name);
    if (Object.hasOwn(bindings, key)) continue;
    visiting.add(id);
    pending.push({ id, finish: true });
    const children = edges(node);
    for (const [, child] of children) pending.push({ id: child, finish: false });
    const runtime = node.sharedSources && runtimeKey(key, node);
    if (runtime) {
      // Aliases of the same checkout were already collapsed by the installation plan.
      if (runtimes.has(runtime))
        throw new Error('Conflicting shard runtime identity for ' + node.name + ': ' + runtime);
      runtimes.add(runtime);
    }
    // The runtime's own rules link its private children. Stop at its public API here.
    bindings[key] = {
      version: node.version,
      ...(node.sharedOnly && { sharedOnly: true as const }),
      dependencies: node.sharedOnly ? [] : children.map(([, child]) => keys.get(child)!),
      ...(runtime && { modules: runtimeImports(runtime, node) }),
      ...(node.shared?.conditions?.length && { conditions: node.shared.conditions }),
      ...(node.consumer && { consumer: node.consumer }),
    };
  }
  // Different upstream pins can use one physical checkout during development.
  // Keep the mapping in the build map so reports never need to reopen local paths.
  for (const [id, node] of Object.entries(nodes)) {
    if (!node.canonical) continue;
    const key = keys.get(node.canonical);
    if (!key) continue;
    const aliasKey = token(id);
    if (used.has(aliasKey)) throw new Error('Conflicting shard binding identity: ' + aliasKey);
    used.add(aliasKey);
    (bindings[key].aliases ??= []).push(aliasKey);
  }
  for (const node of Object.values(bindings)) node.aliases?.sort();
  const roots = direct.map((children) => Object.fromEntries(children.map(([name, id]) => [name, keys.get(id)!])));
  return { keys, bindings, roots };
}

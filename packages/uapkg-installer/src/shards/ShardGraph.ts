import { checkShardNamespaces } from '@uapkg/package-manifest';
import type { ShardBindingNode, ShardConsumer } from '#installer/shards/ShardBindings.ts';
import { runtimeKey, shardNames, token } from '#installer/shards/ShardCpp.ts';
import { runtimeImports } from '#installer/shards/ShardRuntime.ts';

type Nodes = Readonly<Record<string, ShardBindingNode>>;

export function validateRuntimeDependencies(
  owner: Pick<ShardBindingNode, 'name' | 'shardType' | 'build'>,
  edges: Readonly<Record<string, string>>,
  nodes: Nodes,
) {
  if (owner.shardType !== 'runtime') return;
  for (const name of shardNames(owner, 'publicShards')) {
    if (nodes[edges[name]]?.shardType === 'embedded')
      throw new Error(
        'Cannot expose embedded shard "' +
          name +
          '" across a runtime boundary in ' +
          owner.name +
          '. Move it to privateShards or use a runtime dependency.',
      );
  }
}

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
      shardType: ShardBindingNode['shardType'];
      aliases?: string[];
      dependencies: string[];
      modules?: string[];
      build?: ShardBindingNode['build'];
    }
  > = {};
  const order: string[] = [];
  const visiting = new Set<string>();
  const pending = [...keys.keys()].map((id) => ({ id, finish: false }));
  while (pending.length) {
    const { id, finish } = pending.pop()!;
    const node = nodes[id];
    const key = keys.get(id)!;
    if (finish) {
      order.push(id);
      visiting.delete(id);
      continue;
    }
    if (visiting.has(id)) throw new Error('Circular shard dependency at ' + node.name);
    if (Object.hasOwn(bindings, key)) continue;
    visiting.add(id);
    pending.push({ id, finish: true });
    const children = edges(node);
    validateRuntimeDependencies(node, node.shards, nodes);
    for (const [, child] of children) pending.push({ id: child, finish: false });
    const runtime = node.shardType === 'runtime' && runtimeKey(key, node);
    if (runtime) {
      // Aliases of the same checkout were already collapsed by the installation plan.
      if (runtimes.has(runtime))
        throw new Error('Conflicting shard runtime identity for ' + node.name + ': ' + runtime);
      runtimes.add(runtime);
    }
    // Diagnose unconditional conflicts before publishing build outputs. The
    // module rules also check the full selection for the actual Unreal target.
    const dynamic = node.build?.dynamicallyLoadedModuleNames;
    if (dynamic?.length) {
      const linked = new Set<string>();
      const always = new Set([...(node.build?.publicShards ?? []), ...(node.build?.privateShards ?? [])]);
      for (const [name, child] of children) {
        if (!always.has(name)) continue;
        const dep = nodes[child];
        const modules =
          dep.shardType === 'runtime'
            ? runtimeImports(runtimeKey(keys.get(child)!, dep), dep)
            : (dep.build?.privateDependencyModuleNames ?? []);
        for (const module of modules) linked.add(module.toLowerCase());
      }
      for (const module of dynamic)
        if (linked.has(module.toLowerCase()))
          throw new Error(
            `Shard "${node.name}" cannot dynamically load "${module}" because a direct dependency already links it.`,
          );
    }
    // Keep every edge. UBT starts a fresh traversal in each generated runtime module.
    bindings[key] = {
      version: node.version,
      shardType: node.shardType,
      dependencies: children.map(([, child]) => keys.get(child)!),
      ...(runtime && { modules: runtimeImports(runtime, node) }),
      ...(node.build && { build: node.build }),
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
  return { keys, bindings, roots, order, runtimes };
}

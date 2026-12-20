import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ShardBindingNode, ShardConsumer } from '../../src/shards/ShardBindings.ts';

export async function put(path: string, source: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, source);
}

/** Same two versions, diamond dependency and independent modules in unit and native tests. */
export async function shardProbe(root: string, cache = join(root, 'Plugins/uapkg/.shards')) {
  const nodes: Record<string, ShardBindingNode> = {};
  for (const version of [1, 2]) {
    const directory = join(cache, 'counter-v' + version);
    nodes['v' + version] = { shardType: 'embedded', directory, name: 'counter', version: version + '.0.0', shards: {} };
    await put(
      join(directory, 'include/shard.h'),
      `#pragma once
namespace UAPKG_EMBEDDED { int Version(); int* Counter(); }
`,
    );
    // UBT ordinarily rejects duplicate source basenames.
    await put(
      join(directory, 'src/Common.cpp'),
      `#include "../include/shard.h"
namespace UAPKG_EMBEDDED { int Version() { return ${version}; } }
`,
    );
    await put(
      join(directory, 'src/nested/Common.cpp'),
      `#include "../../include/shard.h"
namespace UAPKG_EMBEDDED { int* Counter() { static int Value = 0; return &Value; } }
`,
    );
  }
  for (const name of ['@scope/legacy', 'via-modern']) {
    const directory = join(cache, name);
    nodes[name] = {
      shardType: 'embedded',
      directory,
      name,
      version: '1.0.0',
      build: { publicShards: ['counter'] },
      shards: { counter: name === 'via-modern' ? 'v2' : 'v1' },
    };
    await put(
      join(directory, 'include/shard.h'),
      `#pragma once
namespace UAPKG_EMBEDDED {
    inline int Version() { return deps::pkg::counter::Version(); }
    inline int* Counter() { return deps::pkg::counter::Counter(); }
}
`,
    );
  }
  const consumers: ShardConsumer[] = [
    {
      directory: join(root, 'Plugins/Inventory'),
      shards: { counter: 'v2', '@scope/legacy': '@scope/legacy', 'via-modern': 'via-modern' },
    },
    { directory: join(root, 'Plugins/Crafting'), shards: { counter: 'v2' } },
    { directory: join(root, 'Plugins/uapkg/Serialization'), shards: { counter: 'v1' } },
  ];
  return { nodes, consumers };
}

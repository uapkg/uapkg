export const RuntimeShardReflection = {
  id: 'runtimeShardReflection',
  title: 'Runtime shard reflection',
  description: 'Declare Unreal reflected types in runtime shards.',
  propagation: 'dependency-chain',
  appliesTo: ['runtime'],
  warning: 'Generated type paths can change across upgrades, breaking save files and multiplayer compatibility.',
  documentation: 'docs/experimental/runtime-shard-reflection.md',
} as const;

import { z } from 'zod';
import { dependencyName } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';
import { ShardDependencySchema } from '#package-manifest-schema/manifest/DependencySchema.ts';
import { PluginManifestSchema } from '#package-manifest-schema/manifest/PluginManifestSchema.ts';
import {
  EmbeddedBuildSchema,
  RuntimeBuildSchema,
  RuntimeBuildInput,
  runtimeBuildInput,
} from '#package-manifest-schema/manifest/ShardBuildSchema.ts';

/** A shard has one compilation owner, even when it depends on both types. */
const shard = PluginManifestSchema.extend({
  kind: z.literal('shard'),
  mount: z.never({ error: 'Set mount only on a plugin.' }).optional(),
  shared: z.never({ error: 'Use shardType and build. Mixed shards are not supported.' }).optional(),
  consumer: z.never({ error: 'Use shardType and build.' }).optional(),

  peerDependencies: z.never().optional(),
  integration: z.never().optional(),
  lifecycle: z.never().optional(),
  permissions: z.never().optional(),
});

export function shardManifestWith<T extends z.ZodType>(shards: T) {
  return z
    .discriminatedUnion(
      'shardType',
      [
        shard.extend({
          dependencies: shards,
          shardType: z.literal('embedded'),
          build: EmbeddedBuildSchema.optional(),
        }),
        shard.extend({
          dependencies: shards,
          shardType: z.literal('runtime'),
          build: RuntimeBuildInput.optional(),
        }),
      ],
      { error: 'A shard requires shardType "embedded" or "runtime".' },
    )
    .superRefine((manifest, ctx) => {
      if (manifest.shardType === 'runtime' && manifest.build) {
        const checked = RuntimeBuildSchema.safeParse(runtimeBuildInput(manifest));
        if (!checked.success)
          for (const issue of checked.error.issues)
            ctx.addIssue({ code: 'custom', path: ['build', ...issue.path], message: issue.message });
      }
      const shards = new Set(Object.keys(manifest.dependencies ?? {}));
      const declared = new Set<string>();
      const build = manifest.build;
      if (build) {
        for (const [index, rule] of [build, ...(build.conditions ?? [])].entries()) {
          for (const field of ['publicShards', 'privateShards'] as const) {
            rule[field]?.forEach((name, i) => {
              if (!shards.has(name))
                ctx.addIssue({
                  code: 'custom',
                  path: ['build', ...(index ? ['conditions', index - 1] : []), field, i],
                  message: 'Unknown shard "' + name + '". Declare it in dependencies first.',
                });
              declared.add(name);
            });
          }
        }
      }
      for (const name of shards) {
        if (!declared.has(name))
          ctx.addIssue({
            code: 'custom',
            path: ['dependencies', name],
            message:
              'Declare "' +
              name +
              '" in build.privateShards or build.publicShards, either directly or under build.conditions.',
          });
      }
    });
}

export const ShardManifestSchema = shardManifestWith(z.record(dependencyName, ShardDependencySchema).optional());

export type ShardManifest = z.infer<typeof ShardManifestSchema>;

/** Validate the actual files being consumed, including the effect of pack ignore rules. */
export function validateShardFiles(
  paths: readonly string[],
  { shardType }: Pick<ShardManifest, 'shardType'>,
): string[] {
  if (!paths.includes('include/shard.h')) throw new Error('A shard must provide include/shard.h.');
  const sources: string[] = [];
  for (const file of paths) {
    // A backslash can be a literal filename character on Unix but is a separator
    // in generated includes. Validate the original path before any normalization.
    if (/^(?:include|src)[\\/]/i.test(file) && /[\\"\p{Cc}]/u.test(file))
      throw new Error(
        'Unsafe shard include path. Use forward slashes and avoid quotes or control characters: ' +
          JSON.stringify(file),
      );
    if (/^shared[\\/](?:include|src)(?:[\\/]|$)/i.test(file))
      throw new Error('Use include/shard.h and src/ at the shard root. Split mixed shards into separate packages.');
    if (file.toLowerCase() === 'src/lifecycle.cpp' && (shardType !== 'runtime' || file !== 'src/lifecycle.cpp'))
      throw new Error(
        'src/lifecycle.cpp is reserved for runtime shard callbacks. Use that exact path for a runtime, or rename this file.',
      );
    if (file.toLowerCase() === 'include/reflection/shard.h')
      throw new Error(file + ': shard.h is reserved for the runtime entry. Rename this reflected header.');
    if (/^(?:src|include)\/(?:.*\/)?uapkg\/(?:reflection|deps)\//i.test(file))
      throw new Error('Move ' + file + ' outside the reserved uapkg/reflection/ and uapkg/deps/ include paths.');
    if (
      /\.(?:uplugin|uproject|build\.cs|target\.cs|generated\.h|uasset|umap|ubulk|uexp|utoc|ucas|pak)$/i.test(file) ||
      /^(?:Content|Config|Binaries)\//i.test(file)
    ) {
      throw new Error(`A shard cannot contain Unreal assets, descriptors, module rules or generated headers: ${file}`);
    }
    if (/^\.uapkg\/(?:integration|lifecycle\/(?:prepack|postinstall))\.(?:ts|m?js)$/i.test(file)) {
      throw new Error(`A shard cannot contain lifecycle or integration entries: ${file}`);
    }
    if (file.startsWith('src/') && file.endsWith('.cpp')) sources.push(file);
    else if (/\.(?:cpp|c|cc|cxx|m|mm)$/i.test(file)) {
      throw new Error(`Shard translation units must be .cpp files under src/: ${file}`);
    }
  }
  if (shardType === 'runtime' && !sources.length)
    throw new Error('A runtime shard requires at least one .cpp file under src/.');
  return sources.sort();
}

export function isShardSourceFile(file: string): boolean {
  return /^(?:include|src)\/.*\.(?:cpp|h|hpp|hxx|hh|inl|ipp|inc)$/i.test(file);
}

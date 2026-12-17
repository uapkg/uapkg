import { z } from 'zod';
import { PluginManifestSchema } from '#package-manifest-schema/manifest/PluginManifestSchema.ts';
import { EmbeddedBuildSchema, RuntimeBuildSchema } from '#package-manifest-schema/manifest/ShardBuildSchema.ts';

/** A shard has one compilation owner, even when it depends on both types. */
const shard = PluginManifestSchema.extend({
  kind: z.literal('shard'),
  shared: z.never({ error: 'Use shardType and build. Mixed shards are not supported.' }).optional(),
  consumer: z.never({ error: 'Use shardType and build.' }).optional(),
  dependencies: z.never().optional(),
  devDependencies: z.never().optional(),
  peerDependencies: z.never().optional(),
  integration: z.never().optional(),
  lifecycle: z.never().optional(),
  permissions: z.never().optional(),
});

export function shardManifestWith<T extends z.ZodType>(shards: T) {
  return z.discriminatedUnion(
    'shardType',
    [
      shard.extend({ shards, shardType: z.literal('embedded'), build: EmbeddedBuildSchema.optional() }),
      shard.extend({ shards, shardType: z.literal('runtime'), build: RuntimeBuildSchema.optional() }),
    ],
    { error: 'A shard requires shardType "embedded" or "runtime".' },
  );
}

export const ShardManifestSchema = shardManifestWith(shard.shape.shards);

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

/** Catch common Unreal Header Tool declarations before a host tries to compile a shard. */
export function validateShardCpp(file: string, contents: string): void {
  const code = contents.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  if (/\bIMPLEMENT_(?:PRIMARY_GAME_MODULE|GAME_MODULE|MODULE)\s*\(/.test(code)) {
    throw new Error(`Unreal module registration is not supported in shard sources: ${file}`);
  }
  if (
    /#\s*include\s*[<"][^>"]*\.generated\.h[>"]/.test(code) ||
    /\b(?:UCLASS|USTRUCT|UENUM|UINTERFACE|UFUNCTION|UPROPERTY|UDELEGATE|GENERATED_BODY|GENERATED_UCLASS_BODY)\s*\(/.test(
      code,
    )
  ) {
    throw new Error(`Unreal reflection is not supported in shard sources: ${file}`);
  }
}

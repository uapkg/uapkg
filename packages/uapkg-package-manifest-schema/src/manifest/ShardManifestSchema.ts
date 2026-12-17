import { z } from 'zod';
import { PluginManifestSchema } from '#package-manifest-schema/manifest/PluginManifestSchema.ts';
import { ConsumerShardSchema, SharedShardSchema } from '#package-manifest-schema/manifest/SharedShardSchema.ts';

/** C++ shards may depend on other shards but never install plugins or run lifecycle hooks. */
export const ShardManifestSchema = PluginManifestSchema.extend({
  kind: z.literal('shard'),
  shared: SharedShardSchema.optional(),
  consumer: ConsumerShardSchema.optional(),
  dependencies: z.never().optional(),
  devDependencies: z.never().optional(),
  peerDependencies: z.never().optional(),
  integration: z.never().optional(),
  lifecycle: z.never().optional(),
  permissions: z.never().optional(),
});

export type ShardManifest = z.infer<typeof ShardManifestSchema>;

/** Other shared/ content, such as documentation, does not opt into a runtime. */
export function isSharedShardPath(file: string): boolean {
  return /^shared\/(?:include|src)(?:\/|$)/i.test(file);
}

/** Validate the actual files being consumed, including the effect of pack ignore rules. */
export function validateShardFiles(
  paths: readonly string[],
  options: Pick<ShardManifest, 'shared' | 'consumer'> = {},
): string[] | undefined {
  const privateHeader = paths.includes('include/shard.h');
  if (!privateHeader && !paths.some(isSharedShardPath)) throw new Error('A shard must provide include/shard.h.');
  if (!privateHeader && options.consumer)
    throw new Error('The consumer configuration requires include/shard.h. Use shared for a shared-only runtime.');
  let sharedSources: string[] | undefined;
  for (const file of paths) {
    // A backslash can be a literal filename character on Unix but is a separator
    // in generated includes. Validate the original path before any normalization.
    if (/^(?:shared[\\/])?(?:include|src)[\\/]/i.test(file) && /[\\"\p{Cc}]/u.test(file))
      throw new Error(
        'Unsafe shard include path. Use forward slashes and avoid quotes or control characters: ' +
          JSON.stringify(file),
      );
    const shared = isSharedShardPath(file);
    if (shared) {
      if (!/^shared\/(?:include|src)\//.test(file))
        throw new Error('Use lowercase shared/include/ and shared/src/ for the shard runtime: ' + file);
      sharedSources ??= [];
      if (file.startsWith('shared/src/') && file.endsWith('.cpp')) sharedSources.push(file);
    }
    if (
      /\.(?:uplugin|uproject|build\.cs|target\.cs|generated\.h|uasset|umap|ubulk|uexp|utoc|ucas|pak)$/i.test(file) ||
      /^(?:Content|Config|Binaries)\//i.test(file)
    ) {
      throw new Error(`A shard cannot contain Unreal assets, descriptors, module rules or generated headers: ${file}`);
    }
    if (/^\.uapkg\/(?:integration|lifecycle\/(?:prepack|postinstall))\.(?:ts|m?js)$/i.test(file)) {
      throw new Error(`A shard cannot contain lifecycle or integration entries: ${file}`);
    }
    const sourceRoot = shared ? 'shared/src/' : 'src/';
    if (/\.(?:cpp|c|cc|cxx|m|mm)$/i.test(file) && !(file.startsWith(sourceRoot) && file.endsWith('.cpp'))) {
      throw new Error(`Shard translation units must be .cpp files under ${sourceRoot}: ${file}`);
    }
  }
  if (options.shared && !sharedSources)
    throw new Error('The shared configuration in uapkg.json requires shared/include/shard.h and shared/src/*.cpp.');
  if (sharedSources && (!paths.includes('shared/include/shard.h') || !sharedSources.length)) {
    throw new Error(
      'A shared shard runtime requires shared/include/shard.h and at least one .cpp file under shared/src/.',
    );
  }
  if (!privateHeader && paths.some((file) => /^src\//i.test(file) && isShardSourceFile(file)))
    throw new Error('A shard with private sources in src/ must provide include/shard.h.');
  return sharedSources?.sort();
}

export function isShardSourceFile(file: string): boolean {
  return /^(?:shared\/)?(?:include|src)\/.*\.(?:cpp|h|hpp|hxx|hh|inl|ipp|inc)$/i.test(file);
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

import { z } from 'zod';
import { PluginManifestSchema } from '#package-manifest-schema/manifest/PluginManifestSchema.ts';

/** Private C++ sources may depend on other shards but never install plugins or run lifecycle hooks. */
export const ShardManifestSchema = PluginManifestSchema.extend({
  kind: z.literal('shard'),
  dependencies: z.never().optional(),
  devDependencies: z.never().optional(),
  peerDependencies: z.never().optional(),
  integration: z.never().optional(),
  lifecycle: z.never().optional(),
  permissions: z.never().optional(),
});

export type ShardManifest = z.infer<typeof ShardManifestSchema>;

/** Validate the actual files being consumed, including the effect of pack ignore rules. */
export function validateShardFiles(paths: readonly string[]): void {
  if (!paths.includes('include/shard.h')) throw new Error('A shard must provide include/shard.h.');
  for (const file of paths) {
    if (
      /\.(?:uplugin|uproject|build\.cs|target\.cs|generated\.h|uasset|umap|ubulk|uexp|utoc|ucas|pak)$/i.test(file) ||
      /^(?:Content|Config|Binaries)\//i.test(file)
    ) {
      throw new Error(`A shard cannot contain Unreal assets, descriptors, module rules or generated headers: ${file}`);
    }
    if (/^\.uapkg\/(?:integration|lifecycle\/(?:prepack|postinstall))\.(?:ts|m?js)$/i.test(file)) {
      throw new Error(`A shard cannot contain lifecycle or integration entries: ${file}`);
    }
    if (/\.(?:cpp|c|cc|cxx|m|mm)$/i.test(file) && !(file.startsWith('src/') && file.endsWith('.cpp'))) {
      throw new Error(`Shard translation units must be .cpp files under src/: ${file}`);
    }
  }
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

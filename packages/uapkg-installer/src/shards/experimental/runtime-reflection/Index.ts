import { join } from 'node:path';
import { reflectionPath } from '@uapkg/package-manifest-schema';
import { include, runtimeNamespace } from '#installer/shards/ShardCpp.ts';
export interface ReflectionView {
  file: string;
  includes: string[];
}

export function indexReflection(
  headers: Record<string, string>,
  reflection: readonly ReflectionView[],
  runtime: string,
  folder: string,
) {
  // Keep Unreal includes at global scope and give Rider a distinct owner for each version's
  // authored declarations. UHT only sees the separate, globally named native headers.
  for (const { file, includes } of reflection) {
    headers['include/' + reflectionPath(file)] =
      [
        '#pragma once',
        '#pragma push_macro("UAPKG_OWNER")',
        '#undef UAPKG_OWNER',
        '#define UAPKG_OWNER 0x' + runtime + 'ULL',
        '#pragma push_macro("UAPKG_EXPORT")',
        '#undef UAPKG_EXPORT',
        '#define UAPKG_EXPORT',
        '#pragma push_macro("UAPKG_REFLECTED")',
        '#undef UAPKG_REFLECTED',
        '#define UAPKG_REFLECTED(Type) Type',
        ...includes,
        'namespace ' + runtimeNamespace(runtime) + ' {',
      ].join('\n') +
      '\n' +
      include(join(folder, 's', file)) +
      '}\n#pragma pop_macro("UAPKG_REFLECTED")\n#pragma pop_macro("UAPKG_EXPORT")\n#pragma pop_macro("UAPKG_OWNER")\n';
  }
}

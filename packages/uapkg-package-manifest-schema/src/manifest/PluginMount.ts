import { z } from 'zod';

/** Reserved inside a physical mount. It must never be treated as part of a checkout. */
export const PLUGIN_MOUNT_MARKER = '.uapkg-mount.json';

/** These names are not portable filesystem entries, even when accepted by the host OS. */
export function pluginMountName(name: string): boolean {
  return (
    !!name &&
    !name.startsWith('.') &&
    !/[\\/<>:"|?*\p{Cc}]|[. ]$/u.test(name) &&
    !/^(?:node_modules|con|prn|aux|nul|com\d|lpt\d|git~\d+)(?:\.|$)/i.test(name)
  );
}

/** A matching module manifest can make Unreal load an unrelated Editor's DLL. */
export function unrealBuildArtifact(name: string): boolean {
  return (
    /\.(?:modules|target|receipt|ubtmanifest|upluginmanifest|version|generated\.h|gen\.cpp)$/i.test(name) ||
    /^(?:lib)?(?:Unreal|UE[45])(?:Editor|Game|Client|Server)(?:[-.]|$)/i.test(name)
  );
}

const input = z.string().refine((path) => {
  const parts = path.split('/');
  const root = parts[0] === 'Platforms' ? 2 : 0;
  return (
    parts[root] === 'Binaries' &&
    parts.length > root + 1 &&
    parts.every((part) => pluginMountName(part) && !unrealBuildArtifact(part)) &&
    !parts.some((part) => /^(?:Intermediate|Saved|DerivedDataCache)$|\.(?:uplugin|uproject)$/i.test(part))
  );
}, 'Use a relative SDK file or directory under Binaries/ or Platforms/<platform>/Binaries/. Unreal build products are not mount inputs.');

export const PluginMountSchema = z.strictObject({
  inputs: z
    .array(input)
    .refine(
      (values) => new Set(values.map((path) => path.toLowerCase())).size === values.length,
      'Declare each mount input only once.',
    ),
});

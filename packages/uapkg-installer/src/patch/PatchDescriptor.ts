import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';

const description = new Set([
  'FriendlyName',
  'Description',
  'Category',
  'CreatedBy',
  'CreatedByURL',
  'DocsURL',
  'MarketplaceURL',
  'SupportURL',
  'EngineVersion',
]);
const flags = new Set(['IsBetaVersion', 'IsExperimentalVersion', 'HasExplicitPlatforms']);
const platforms = new Set(['PlatformAllowList', 'PlatformDenyList', 'WhitelistPlatforms', 'BlacklistPlatforms']);

export function isRootDescriptor(path: string): boolean {
  return /^[^/]+\.uplugin$/i.test(path);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Preserve every unrecognized field. Only presentation and platform filters can change. */
function protectedFields(descriptor: Record<string, unknown>, module = false): Record<string, unknown> {
  const preserved: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(descriptor)) {
    if (platforms.has(key) || (!module && key === 'SupportedTargetPlatforms')) {
      if (!Array.isArray(value) || !value.every((platform) => typeof platform === 'string')) throw new Error(key);
    } else if (!module && (description.has(key) || flags.has(key))) {
      if (typeof value !== (description.has(key) ? 'string' : 'boolean')) throw new Error(key);
    } else if (!module && key === 'Modules') {
      if (!Array.isArray(value)) throw new Error(key);
      preserved[key] = value.map((entry: unknown) => {
        if (!object(entry)) throw new Error(key);
        return protectedFields(entry, true);
      });
    } else {
      preserved[key] = value;
    }
  }
  return preserved;
}

function descriptorIdentity(bytes: Buffer): Record<string, unknown> {
  if (!isUtf8(bytes)) throw new Error('encoding');
  const parsed: unknown = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
  if (!object(parsed) || !Number.isInteger(parsed.FileVersion ?? parsed.PluginFileVersion))
    throw new Error('FileVersion');
  return protectedFields(parsed);
}

export function descriptorPatchIssue(
  path: string,
  before: Buffer | null,
  after: Buffer | null,
  binary: boolean,
): string | undefined {
  if (!isRootDescriptor(path)) return;
  if (!before || !after || binary) return 'plugin descriptors require an in-place text edit';
  try {
    if (!isDeepStrictEqual(descriptorIdentity(before), descriptorIdentity(after)))
      return 'plugin descriptor identity, dependencies and executable settings are protected';
  } catch {
    return 'invalid Unreal plugin descriptor';
  }
}

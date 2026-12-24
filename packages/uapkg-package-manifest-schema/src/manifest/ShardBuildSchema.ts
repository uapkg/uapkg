import { Experiments, manifestContext, type Experimental } from '@uapkg/common-schema';
import { dependencyName } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';
import { z } from 'zod';

// These names enter generated C# rules. Generated modules are reached only through shard edges.
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const moduleName = z
  .string()
  .regex(identifier, 'Expected an Unreal module identifier.')
  .refine(
    (name) => !/^(?:UapkgDev_|UapkgRt_|UapkgIndex_|UapkgShardRuntime$|UapkgShardRules$|UapkgGuard$)/i.test(name),
    'uapkg manages generated modules automatically. List runtime shards under "dependencies".',
  );

// Avoid accepting free-form preprocessor tokens, quoting or command-line options.
const definition = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*(?:=(?:[A-Za-z_][A-Za-z0-9_]*|-?(?:0|[1-9][0-9]*|0[xX][0-9A-Fa-f]+)))?$/,
    'Expected NAME or NAME=value with an integer or identifier value.',
  )
  .refine(
    (value) =>
      !/^(?:UAPKG_|UE_|PLATFORM_|WITH_(?:EDITOR|EDITORONLY_DATA|ENGINE|DEV_AUTOMATION_TESTS|PERF_AUTOMATION_TESTS)(?:=|$))/.test(
        value,
      ),
    'Choose a shard-specific private definition instead of a reserved build macro.',
  );

const embeddedSettings = {
  publicShards: z.array(dependencyName).optional(),
  privateShards: z.array(dependencyName).optional(),
  privateDependencyModuleNames: z.array(moduleName).optional(),
  dynamicallyLoadedModuleNames: z.array(moduleName).optional(),
};
const settings = {
  ...embeddedSettings,
  publicDependencyModuleNames: z.array(moduleName).optional(),
  privateDefinitions: z.array(definition).optional(),
  publicDefinitions: z
    .never({ error: 'Runtime shards cannot export preprocessor definitions. Use privateDefinitions.' })
    .optional(),
};
const predicates = {
  target: z.enum(['Game', 'Editor', 'Client', 'Server', 'Program']).optional(),
  platform: z.string().regex(identifier, 'Expected an Unreal platform name.').optional(),
  configuration: z.enum(['Debug', 'DebugGame', 'Development', 'Test', 'Shipping']).optional(),
  withEditor: z.boolean().optional(),
  withDevAutomationTests: z.boolean().optional(),
};
const fields = [
  'publicShards',
  'privateShards',
  'reflectionHeaders',
  'publicDependencyModuleNames',
  'privateDependencyModuleNames',
  'dynamicallyLoadedModuleNames',
  'privateDefinitions',
] as const;
const condition = z.strictObject({
  ...predicates,
  ...settings,
  reflectionHeaders: z
    .array(
      z
        .string()
        .refine(
          (value) =>
            value.endsWith('.h') &&
            !value.endsWith('.generated.h') &&
            value.split('/').every((part) => part && !/[. ]$|[\\:<>"|?*\p{Cc}]/u.test(part)),
          'Use a relative .h path under include/reflection/ or src/reflection/, e.g. Data/Item.h.',
        ),
    )
    .optional(),
});
type Condition = z.infer<typeof condition>;

// The same name may appear in disjoint rules, e.g. different values for Editor and Game.
function overlaps(a: Condition, b: Condition) {
  for (const key of ['target', 'configuration', 'withEditor', 'withDevAutomationTests'] as const)
    if (a[key] !== undefined && b[key] !== undefined && a[key] !== b[key]) return false;
  if (a.platform && b.platform && a.platform.toLowerCase() !== b.platform.toLowerCase()) return false;
  return true;
}

function checkSettings(scope: 'runtime' | 'embedded') {
  return (config: Condition & { conditions?: Condition[] }, ctx: z.RefinementCtx) => {
    const seen = new Map<string, Condition[]>();
    const check = (rule: Condition, path: (string | number)[]) => {
      for (const field of fields) {
        rule[field]?.forEach((value, index) => {
          const macro = field === 'privateDefinitions';
          const shard = field === 'publicShards' || field === 'privateShards';
          const header = field === 'reflectionHeaders';
          const key = macro
            ? 'macro:' + value.split('=')[0]
            : shard
              ? 'shard:' + value
              : header
                ? 'header:' + value.toLowerCase()
                : value.toLowerCase();
          const previous = seen.get(key) ?? [];
          if (key === 'core' && ((scope === 'runtime' && path.length) || field === 'dynamicallyLoadedModuleNames')) {
            ctx.addIssue({
              code: 'custom',
              path: [...path, field, index],
              message: 'Core cannot be dynamically loaded or conditionally linked by a runtime shard.',
            });
          } else if (header && previous.length) {
            ctx.addIssue({
              code: 'custom',
              path: [...path, field, index],
              message: 'Select reflection header ' + value + ' in only one condition.',
            });
          } else if (previous.some((other) => overlaps(other, rule))) {
            const name = shard
              ? 'shard ' + value
              : macro
                ? 'private definition ' + value.split('=')[0]
                : 'Unreal module ' + value;
            ctx.addIssue({
              code: 'custom',
              path: [...path, field, index],
              message: `Declare ${name} only once for any given target.`,
            });
          }
          previous.push(rule);
          seen.set(key, previous);
        });
      }
    };
    check(config, []);
    config.conditions?.forEach((rule, index) => {
      const path = ['conditions', index];
      if (!Object.keys(predicates).some((key) => Object.hasOwn(rule, key)))
        ctx.addIssue({ code: 'custom', path, message: 'Each condition requires at least one target filter.' });
      if (!fields.some((key) => rule[key]?.length))
        ctx.addIssue({
          code: 'custom',
          path,
          message: 'Each condition must add a dependency, reflection header or definition.',
        });
      check(rule, path);
    });
    if (scope === 'embedded' && !seen.size)
      ctx.addIssue({
        code: 'custom',
        message: 'The embedded build section must add a shard or Unreal module dependency.',
      });
  };
}

export const RuntimeBuildSchema = z
  .strictObject({
    ...settings,
    conditions: z.array(condition).optional(),
  })
  .superRefine(checkSettings('runtime'));

// Embedded code is compiled in the host module. Never export dependencies or inject definitions into it.
export const EmbeddedBuildSchema = z
  .strictObject({
    ...embeddedSettings,
    conditions: z.array(z.strictObject({ ...predicates, ...embeddedSettings })).optional(),
  })
  .superRefine(checkSettings('embedded'));

// Preserve even inactive settings for manifest round trips. Only active fields reach UBT.
export const RuntimeBuildInput = z.strictObject({
  ...settings,
  conditions: z.array(condition.extend({ reflectionHeaders: z.unknown().optional() })).optional(),
});
export type RuntimeInput = { experimental?: Experimental; build?: z.infer<typeof RuntimeBuildInput> };
export function runtimeBuildInput(manifest: RuntimeInput) {
  const build = manifest.build;
  if (!build?.conditions || manifestContext(manifest).experiments.has(Experiments.RuntimeShardReflection)) return build;
  const conditions = build.conditions.flatMap((rule) => {
    if (!Object.hasOwn(rule, 'reflectionHeaders')) return [rule];
    const { reflectionHeaders: _ignored, ...rest } = rule;
    return Object.keys(rest).some((k) => Object.hasOwn(settings, k)) ? [rest] : [];
  });
  return { ...build, conditions };
}
export function effectiveShardBuild(
  manifest: RuntimeInput & { shardType: 'embedded' | 'runtime' },
): z.infer<typeof RuntimeBuildSchema> | undefined {
  if (!manifest.build) return;
  return manifest.shardType === 'runtime'
    ? RuntimeBuildSchema.parse(runtimeBuildInput(manifest))
    : EmbeddedBuildSchema.parse(manifest.build);
}
export function ignoredExperimentSettings(manifest: RuntimeInput) {
  if (manifestContext(manifest).experiments.has(Experiments.RuntimeShardReflection)) return [];
  return (manifest.build?.conditions ?? []).flatMap((rule, i) =>
    Object.hasOwn(rule, 'reflectionHeaders')
      ? [
          {
            feature: Experiments.RuntimeShardReflection,
            path: 'build.conditions[' + i + '].reflectionHeaders',
          },
        ]
      : [],
  );
}

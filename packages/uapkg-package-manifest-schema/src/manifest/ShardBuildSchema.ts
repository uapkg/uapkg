import { z } from 'zod';

// These names enter generated C# rules. Generated modules are reached only through shard edges.
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const moduleName = z
  .string()
  .regex(identifier, 'Expected an Unreal module identifier.')
  .refine(
    (name) => !/^(?:UapkgRt_|UapkgIndex_|UapkgShardRuntime$|UapkgShardRules$)/i.test(name),
    'Declare generated runtime dependencies in shards instead of naming a uapkg module.',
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
  'publicDependencyModuleNames',
  'privateDependencyModuleNames',
  'dynamicallyLoadedModuleNames',
  'privateDefinitions',
] as const;
const condition = z.strictObject({ ...predicates, ...settings });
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
          const key = macro ? 'macro:' + value.split('=')[0] : value.toLowerCase();
          const previous = seen.get(key) ?? [];
          if (key === 'core' && ((scope === 'runtime' && path.length) || field === 'dynamicallyLoadedModuleNames')) {
            ctx.addIssue({
              code: 'custom',
              path: [...path, field, index],
              message: 'Core cannot be dynamically loaded or conditionally linked by a runtime shard.',
            });
          } else if (previous.some((other) => overlaps(other, rule))) {
            const name = macro ? 'private definition ' + value.split('=')[0] : 'Unreal module ' + value;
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
        ctx.addIssue({ code: 'custom', path, message: 'Each condition must add a dependency or definition.' });
      check(rule, path);
    });
    if (scope === 'embedded' && !seen.size)
      ctx.addIssue({ code: 'custom', message: 'The embedded build section must add an Unreal module dependency.' });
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

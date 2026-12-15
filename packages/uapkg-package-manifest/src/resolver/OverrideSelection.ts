import { isDeepStrictEqual } from 'node:util';
import { createDiagnostic, type Diagnostic } from '@uapkg/diagnostics';
import { splitOverrideSelector, type ProjectOverride } from '@uapkg/package-manifest-schema';
import semver from 'semver';

interface Rule {
  selector: string;
  value: ProjectOverride;
  range?: string;
  exact?: boolean;
}

/** Match the upstream version once. Replacements never trigger a second override. */
export class OverrideSelection {
  private readonly byName = new Map<string, Rule[]>();

  constructor(overrides: Record<string, ProjectOverride> = {}) {
    for (const selector of Object.keys(overrides).sort()) {
      const parsed = splitOverrideSelector(selector);
      if (!parsed)
        throw new Error(
          'Invalid override selector "' + selector + '". Use a package name, name@version or name@range.',
        );
      const { name, range, exact } = parsed;
      const value = overrides[selector]!;
      const rules = this.byName.get(name) ?? [];
      if (range && !exact) {
        for (const other of rules) {
          if (
            other.range &&
            !other.exact &&
            !isDeepStrictEqual(value, other.value) &&
            semver.intersects(range, other.range)
          )
            throw new Error(
              'Conflicting overlapping override selectors "' +
                other.selector +
                '" and "' +
                selector +
                '". Use disjoint ranges or an exact version.',
            );
        }
      }
      rules.push({ selector, range, exact, value });
      this.byName.set(name, rules);
    }
  }

  has(name: string) {
    return this.byName.has(name);
  }
  hasSelectors(name: string) {
    return !!this.byName.get(name)?.some((rule) => rule.range);
  }

  select(name: string, version?: string): Rule | undefined {
    const rules = this.byName.get(name);
    if (!rules) return;
    if (version) {
      const exact = rules.find((rule) => rule.exact && rule.range === version);
      if (exact) return exact;
      const range = rules.find((rule) => rule.range && !rule.exact && semver.satisfies(version, rule.range));
      if (range) return range;
    }
    return rules.find((rule) => !rule.range);
  }
}

export function overrideWarning(
  name: string,
  version: string,
  selector: string,
  consumer: string,
  range: string,
): Diagnostic | undefined {
  if (semver.satisfies(version, range)) return;
  return createDiagnostic(
    'OVERRIDE_RANGE_MISMATCH',
    'warning',
    `Project override "${selector}" selected ${name}@${version}. ${consumer} requires ${name}@${range}. Continuing with the override.`,
    { packageName: name, version, selector, consumer, range },
    undefined,
    { emitPolicy: 'once' },
  );
}

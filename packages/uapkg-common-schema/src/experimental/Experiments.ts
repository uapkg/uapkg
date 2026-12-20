import { z } from 'zod';
import { RuntimeShardReflection } from '#common-schema/experimental/RuntimeShardReflection.ts';

interface ExperimentDefinition {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly warning: string;
  readonly documentation: string;
  readonly propagation: 'dependency-chain';
  readonly appliesTo: readonly ('project' | 'plugin' | 'embedded' | 'runtime')[];
}
export const Experiments = { RuntimeShardReflection } as const satisfies Record<string, ExperimentDefinition>;
export type Experiment = (typeof Experiments)[keyof typeof Experiments];
export type Experimental = Partial<Record<Experiment['id'], boolean>>;
const definitions = Object.values(Experiments);

// Keep retired IDs here permanently, with migration guidance. Never recycle an ID.
export const experimentHistory: ReadonlyMap<string, string> = new Map();

function unknownMessage(key: string) {
  const previous = experimentHistory.get(key);
  if (previous) return 'Experiment "' + key + '" is no longer available. ' + previous;
  const suggestion = definitions.find(({ id }) => {
    const a = id.toLowerCase(),
      b = key.toLowerCase();
    if (Math.abs(a.length - b.length) > 2) return false;
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (const ch of a) {
      const next = [row[0]! + 1];
      for (let j = 0; j < b.length; j++)
        next.push(Math.min(row[j]! + (ch === b[j] ? 0 : 1), row[j + 1]! + 1, next[j]! + 1));
      row = next;
    }
    return row[b.length]! <= 2;
  });
  return (
    'Unknown experimental feature "' +
    key +
    '". ' +
    (suggestion ? 'Did you mean "' + suggestion.id + '"? ' : '') +
    'Check the name and CLI version. Run "uapkg experimental list".'
  );
}

// Keep the schema representable as JSON Schema for published package claims.
const fields = Object.fromEntries(definitions.map(({ id }) => [id, z.boolean().optional()])) as Record<
  Experiment['id'],
  z.ZodOptional<z.ZodBoolean>
>;
export const ExperimentalSchema = z.strictObject(fields, {
  error: (issue) => (issue.code === 'unrecognized_keys' ? issue.keys.map(unknownMessage).join(' ') : undefined),
});

type Declaration = { readonly experimental?: Experimental };
export class ExperimentSet {
  private readonly flags: Experimental;
  constructor(flags: Experimental = {}) {
    this.flags = flags;
  }
  has(feature: Experiment) {
    return this.flags[feature.id] === true;
  }
  enabled() {
    return definitions.filter((feature) => this.has(feature));
  }
  /** Omission and explicit false have the same meaning in claims and fingerprints. */
  normalized(): Experimental | undefined {
    const enabled = this.enabled();
    return enabled.length ? Object.fromEntries(enabled.map(({ id }) => [id, true])) : undefined;
  }
}

// Keep wire manifests serializable. Bind capabilities to this manifest only.
export function manifestContext<T extends Declaration>(manifest: T) {
  return { manifest, experiments: new ExperimentSet(manifest.experimental) };
}
export function experimentClaims(manifest: Declaration) {
  const experimental = manifestContext(manifest).experiments.normalized();
  return experimental ? { experimental } : {};
}
export function sameExperiments(a: Declaration, b: Declaration) {
  const left = manifestContext(a).experiments,
    right = manifestContext(b).experiments;
  return definitions.every((feature) => left.has(feature) === right.has(feature));
}

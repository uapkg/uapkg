/**
 * Deterministic JSON serialization with sorted keys (deep).
 *
 * Equivalent to `json-stable-stringify` but zero-dependency.
 */
export function stableStringify(value: unknown, space = 0): string {
  return JSON.stringify(sortDeep(value), null, space);
}

function sortDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }

  // File ownership maps can contain a literal "__proto__" entry.
  const sorted: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = sortDeep((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

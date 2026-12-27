export { parseRetryAfter } from '@uapkg/common';

export function retryBackoff(attempt: number, maximumMs = 30_000): number {
  const base = Math.min(maximumMs, 1_000 * 2 ** Math.min(attempt - 1, 20));
  return Math.min(maximumMs, Math.ceil(base * (1 + Math.random() * 0.25)));
}

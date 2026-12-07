import { AsyncLocalStorage } from 'node:async_hooks';

const force = new AsyncLocalStorage<boolean>();

/** Keep nested operations on the caller's flag without sharing it across CLI invocations. */
export function withForce<T>(enabled: boolean, command: () => T): T {
  return force.run(enabled, command);
}

export function useForce(): boolean {
  return force.getStore() ?? false;
}

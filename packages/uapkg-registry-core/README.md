# @uapkg/registry-core

Use `RegistryCore` to look up a configured Git registry, update its local cache
and resolve package versions. Aliases for the same registry share a cache
within the active profile. Pass the alias you selected as `logicalRegistryName`
so a lock timeout identifies the registry you requested.

```ts
import { RegistryCore } from '@uapkg/registry-core';

const core = new RegistryCore();

async function updateRegistry(name: string) {
  const registry = core.getOrCreateRegistry(name);
  if (!registry.ok) return registry;
  return registry.value.ensureUpToDate({ logicalRegistryName: name });
}
```

## Concurrent updates

When an update is needed, `ensureUpToDate` waits up to 60 seconds for the
cache lock. A change of owner does not restart the clock. After acquiring the
lock, the caller checks the registry identity and freshness again. It can
reuse another process's update unless you set `bypassFreshnessCheck` to `true`.

- `LOCK_ACQUISITION_FAILED` includes `lockPath`, `waitedMs` and `timeoutMs`
  in `diagnostic.data`. The `registryName`, last observed `ownerPid` and
  `heartbeatAgeMs` appear when available. Let the other operation finish
  before retrying. A delayed heartbeat alone does not establish that the
  owner exited. Never delete an active lock.
- On Windows, a continuous `EPERM` while opening or inspecting the lock
  is retried for up to 10 seconds within the overall deadline. If `IO_ERROR`
  persists after other updates finish, check permissions on the reported path.

If you use `RegistryLock` directly, `acquire()` makes a nonblocking attempt.
Pass a wait in milliseconds to `acquire(waitMs, { registryName, accessWaitMs })`.
The Windows access retry budget defaults to the requested wait and cannot
extend it. After successful acquisition, call `await lock.release()` in a
`finally` block. Registry updates acquire and release their own lock.

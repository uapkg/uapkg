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
cache lock. Each observed handoff starts a new 60-second window, bounded by
120 seconds from the original request. Each acquisition writes a fresh ID
that stays constant across heartbeats. Only a change between complete owner
records extends the deadline. For example, a handoff observed at 35 seconds
moves the deadline to 95 seconds. A second at 80 seconds moves it to 120.

After acquiring the lock, the caller checks the registry identity and
freshness again. It can reuse another process's update unless you set
`bypassFreshnessCheck` to `true`.

- `LOCK_ACQUISITION_FAILED` includes `lockPath`, `waitedMs` and `timeoutMs`
  in `diagnostic.data`. The effective wait limit `timeoutMs` includes any
  extensions. `ownerTimeoutMs`, `maxWaitMs`, `ownerChanges` and
  `timeoutReason` (`no-progress` or `total`) explain the decision.
  `ownerObservedMs` covers the observed portion of the latest acquisition.
  This duration, `registryName`, last observed `ownerPid` and
  `heartbeatAgeMs` appear when available. Let the other operation finish
  before retrying. A delayed heartbeat alone does not establish that the
  owner exited. Never delete an active lock.
- On Windows, a continuous `EPERM` while opening or inspecting the lock
  is retried for up to 10 seconds within the overall deadline. If `IO_ERROR`
  persists after other updates finish, check permissions on the reported path.

If you use `RegistryLock` directly, `acquire()` makes a nonblocking attempt.
With `acquire(waitMs)`, the total limit defaults to `waitMs`. To allow more
time after a handoff, pass a larger `maxWaitMs`. For example,
`lock.acquire(60_000, { registryName, maxWaitMs: 120_000, accessWaitMs: 10_000 })`
uses the registry update limits. The Windows access retry budget defaults
to `waitMs` and cannot extend the lock deadline. After successful acquisition,
call `await lock.release()` in a `finally` block. Registry updates acquire
and release their own lock.

The exported `RegistryLockData` type requires an `ownerId`. Each acquisition
gets a new ID, even if the same process acquires the lock again. A PID alone
cannot distinguish those acquisitions.

## Registry access failures

If Git cannot update the registry, `ensureUpToDate` returns a
`REGISTRY_UNREACHABLE` diagnostic. With an initialized cache the result
is successful with value `'Failed'` and a warning. Without one the result
is a failure. Check the diagnostic level before deciding whether to retry.

The optional `data.gitExitCode` records the exit code returned by Git.
`data.httpStatus` appears only for an explicit HTTP error in Git's transport
output. Callers of `GitRunner` should also handle a missing
`GIT_ERROR.data.exitCode` when Git could not start or returned no exit code.

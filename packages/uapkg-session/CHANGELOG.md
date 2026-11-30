# @uapkg/session

## 1.8.1

### Patch Changes

- [`8e454cc`](https://github.com/uapkg/uapkg/commit/8e454cc688cde688e28a5c30527fcdbe893ebb62) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Honor registry telemetry cooldowns across CLI invocations and discard unsent batches after a rate limit. Sessions above 95 KiB report their event count and size, along with any crash.

  Store session batches and cooldowns under `sessions/` in the active CLI profile.

- Updated dependencies []:
  - @uapkg/client@1.8.1

## 1.8.0

### Minor Changes

- [`9ab2883`](https://github.com/uapkg/uapkg/commit/9ab288386ed034d31c41908e7955594a7a33fb70) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Report command timings, failures, verified package downloads, and successful installations in background batches to the UAPKG registry. Reporting is enabled by default. Set `telemetry` to `false` in global or project configuration, or set `UAPKG_NO_TELEMETRY=1` to disable it. The CLI can exit while a batch is in flight.

### Patch Changes

- Updated dependencies [[`9ab2883`](https://github.com/uapkg/uapkg/commit/9ab288386ed034d31c41908e7955594a7a33fb70)]:
  - @uapkg/client@1.8.0

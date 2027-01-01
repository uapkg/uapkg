# @uapkg/session

## 1.11.12

## 1.11.11

## 1.11.10

## 1.11.9

## 1.11.8

## 1.11.7

## 1.11.6

## 1.11.5

## 1.11.4

## 1.11.3

## 1.11.2

## 1.11.1

## 1.11.0

## 1.10.2

## 1.10.1

## 1.10.0

## 1.9.8

## 1.9.7

## 1.9.6

## 1.9.5

### Patch Changes

- Updated dependencies []:
  - @uapkg/client@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies []:
  - @uapkg/client@1.9.4

## 1.9.3

### Patch Changes

- Updated dependencies []:
  - @uapkg/client@1.9.3

## 1.9.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/client@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/client@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/client@1.9.0

## 1.8.3

### Patch Changes

- [`f627896`](https://github.com/uapkg/uapkg/commit/f6278969dcfb0b1d46835e074cbcc5e414e79f6f) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Discover the Unreal Engine associated with a project and report its version and branch, or a discovery outcome, once per CLI telemetry session.

- Updated dependencies [[`f627896`](https://github.com/uapkg/uapkg/commit/f6278969dcfb0b1d46835e074cbcc5e414e79f6f)]:
  - @uapkg/client@1.8.3

## 1.8.2

### Patch Changes

- [`afacf96`](https://github.com/uapkg/uapkg/commit/afacf96460a0ca1f7a5fc1a1538a6e95a5f1a373) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Allow the sender to pick up newly sealed telemetry batches in the same millisecond they were written.

- Updated dependencies []:
  - @uapkg/client@1.8.2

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

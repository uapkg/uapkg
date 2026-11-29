---
'@uapkg/cli': patch
'@uapkg/session': patch
---

Honor registry telemetry cooldowns across CLI invocations and discard unsent batches after a rate limit. Sessions above 95 KiB report their event count and size, along with any crash.

Store session batches and cooldowns under `sessions/` in the active CLI profile.

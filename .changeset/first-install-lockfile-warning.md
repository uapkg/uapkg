---
'@uapkg/package-manifest': patch
---

Suppress the missing-lockfile warning during a normal first install. If a required package cannot be resolved, the install reports the resolution error and preserves any existing lockfile.

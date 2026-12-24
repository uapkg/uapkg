---
'@uapkg/cli': patch
---

Declare plugins and shards together in `dependencies`. The CLI detects package kinds from registry, Git, workspace and local sources. All consumers resolve the same declarations. This removes the standalone `shards` and `devDependencies` sections and the `add --dev` option. Use Unreal build rules for target-specific code, including tests shipped with a package.

Honor plugin `peerDependencies` from registry and Git packages as well as local checkouts. uapkg installs a compatible peer when needed, records the dependency in the lockfile and reports incompatible plugin versions during resolution.

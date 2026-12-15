---
'@uapkg/cli': patch
'uapkg-launcher': patch
---

Develop project-owned plugins and shards together with root `workspaces`, explicit `workspace:` dependencies, and shared default and named `catalog:` entries. Install the project's and member plugins' development dependencies with one version 5 lockfile. Workspace membership leaves the project's Unreal plugin enablement unchanged.

Use `--workspace <name>` to edit, inspect, run or pack a member. Use `--workspaces` to report, update or run scripts across members. Packing converts references into portable declarations in the archive and preserves the source manifest. The launcher recognizes the new workspace options.

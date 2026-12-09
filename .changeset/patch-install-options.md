---
'@uapkg/cli': patch
'@uapkg/installer': patch
'@uapkg/package-manifest': patch
---

When `install`, `add`, `update`, or `remove` fails because a patch is unused or conflicts with upstream files, the error hint names the flag that lets you continue for that run.

- `--allow-unused-patches` skips declarations whose package is absent or resolves to a different version or Git commit. For example, `uapkg update mesh-tools@1.5.0 --allow-unused-patches` can install 1.5.0 while you port a patch for 1.4.2.
- `--ignore-patch-failures` installs the verified upstream plugin if a matching patch conflicts with its files. uapkg discards all edits from that patch, including edits to files that succeeded before the conflict.

Both options report skipped patches in text and JSON output. The lockfile records only applied patches. The declaration and patch file stay in the project, and the next ordinary install checks them again. Missing patch files, invalid patch metadata, and source verification errors still fail the command. A frozen install rejects both options.

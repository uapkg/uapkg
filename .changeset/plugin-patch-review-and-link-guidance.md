---
'@uapkg/cli': patch
'@uapkg/installer': patch
---

Review unsaved text edits with `uapkg patch status <package> --diff`. Patch include and exclude filters accept plugin-relative files, directories, and glob patterns with either path separator.

Link commands and their previews report when Git tracks files under the plugin install path and explain when to unlink before staging changes.

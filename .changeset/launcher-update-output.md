---
'@uapkg/cli': patch
'uapkg-launcher': patch
---

The launcher now writes routine update progress and notices to stdout. The CLI repeats update notices on stdout at normal exit. Errors and warnings about yanked or quarantined releases go to stderr.

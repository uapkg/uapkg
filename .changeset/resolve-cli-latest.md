---
'uapkg-launcher': patch
'@uapkg/cli': patch
'@uapkg/config': patch
'@uapkg/lifecycle': patch
'@uapkg/package-manifest': patch
---

Resolve CLI `latest` requests against the signed release index and the configured minimum release age, including first installation and repeated launcher setup. The launcher explains cooldown selections on stdout when routine notices are enabled. Use `--min-release-age=0` to bypass the cooldown for one command, or supply a duration such as `12h` to override the release age for both CLI and package selection.

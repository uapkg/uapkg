---
'@uapkg/cli': patch
'uapkg-launcher': patch
---

Skip optional updates and routine notices for commands such as `--version`, `--json`, and frozen installs. Ordinary commands report slow checks, downloads, and update results on stdout, including in CI and pipes. Automatic checks and downloads share a 60-second network budget. Explicit updates and pinned CLI installs use longer download deadlines.

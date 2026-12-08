---
'@uapkg/cli': patch
---

Build the standalone CLI with Node.js 26.14.0 so Linux single-executable builds can load both the machine-ID and credential-store addons.
Require the single executable to pass qualification on every supported platform before publishing a native CLI release.

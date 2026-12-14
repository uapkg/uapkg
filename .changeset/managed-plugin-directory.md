---
'@uapkg/cli': patch
'@uapkg/installer': patch
'@uapkg/pack': patch
'@uapkg/package-manifest': patch
'@uapkg/package-manifest-schema': patch
---

uapkg now installs registry and Git dependencies in `Plugins/uapkg/<package>` by default.
Direct and transitive dependencies share this directory, so you can add `/Plugins/uapkg/`
to your project's `.gitignore`.

Explicit project paths still take precedence. Existing installations are not moved automatically.
To keep a plugin in `Plugins/mesh`, set `"path": "Plugins/mesh"` on its dependency in the project's `uapkg.json`.

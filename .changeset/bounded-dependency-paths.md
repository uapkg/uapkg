---
'@uapkg/cli': patch
'@uapkg/package-manifest': patch
---

Keep `uapkg why` responsive on deeply shared dependency graphs by counting paths exactly and showing up to 50 examples across resolved instances. Include each dependency's origin and lockfile identity so identical versions from different registries can be distinguished in text and JSON.

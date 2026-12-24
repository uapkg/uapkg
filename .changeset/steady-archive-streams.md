---
'@uapkg/cli': patch
---

Fix intermittent crashes in the packaged CLI when packing archives or downloading plugins, shards and release assets. Local version conflicts now identify the checkout and unmet requirements. Vendoring errors identify the affected package and why its source cannot be included.

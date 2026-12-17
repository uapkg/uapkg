---
'@uapkg/cli': patch
---

Runtime shards can declare private Unreal types in `src/reflection.h`. The CLI generates unique headers and type names per resolved runtime, so multiple versions can use the same C++ names without changing the host's namespace settings. Run `uapkg sync` after editing reflection declarations. Vendored builds include the generated headers.

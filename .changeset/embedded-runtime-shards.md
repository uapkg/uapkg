---
'@uapkg/cli': patch
---

Shard packages now require `shardType` to be `embedded` or `runtime`. Choose it with `uapkg init --kind shard --shard-type <type>`. Both use `include/shard.h`, `src/` and type-checked `build` settings. Use `UAPKG_EMBEDDED` or `UAPKG_RUNTIME` and call functions directly through the package namespace.

Runtime modules can compile their own embedded dependencies. Each resolved embedded instance is compiled once per owning module, even through multiple paths. Split mixed packages into separate shards with an explicit dependency, then regenerate the bindings with `uapkg install`.

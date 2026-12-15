---
'@uapkg/cli': patch
'uapkg-launcher': patch
---

Add C++ shards with per-module state, nested dependency resolution, and support for multiple versions within a single Unreal module. `uapkg add` detects shards from registry package records and local manifests. Registry records without `kind` default to plugins. Use `--shard` for Git shards or to require a shard explicitly. The CLI installs registry and Git shards under `Plugins/uapkg/.shards/<name>/<version>-<short-id>/` by default and generates project-specific build bindings.

Declare permanent local plugin and shard checkouts with `local:`. Frozen installs verify resolution metadata while allowing local source edits. Temporary project overrides now use `link:` or the `link` field. Rename existing `overrides.<name>.local` entries to `link`.

Use project overrides for both plugins and shards. Match a package name, version range, or exact version to select a registry release, Git source, custom path, or development checkout. Explicit replacements outside a consumer's range produce a warning. Pin, link and patch shards from the CLI, including individual versions of a nested shard.

The launcher recognizes shard manifests when locating the enclosing project's CLI version.

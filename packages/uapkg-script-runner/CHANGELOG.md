# @uapkg/script-runner

## 1.11.12

## 1.11.11

## 1.11.10

## 1.11.9

## 1.11.8

## 1.11.7

## 1.11.6

## 1.11.5

## 1.11.4

## 1.11.3

## 1.11.2

## 1.11.1

## 1.11.0

## 1.10.2

## 1.10.1

## 1.10.0

### Minor Changes

- [`be37a48`](https://github.com/uapkg/uapkg/commit/be37a480dd3f0705ff8e84c9459d5c2adb7b61ea) - Define reusable commands in the top-level `scripts` map of a project or plugin's `uapkg.json`.
  For example, add `"scripts": { "test": "node ./scripts/test.mjs" }` and run `uapkg run test`.
  Use `uapkg run` to list the scripts in the nearest manifest.

  - From inside a plugin, `uapkg run test` selects the plugin's script. Use `uapkg run test --project` to run the enclosing game's script with the game's configuration.
  - Use `uapkg run test --if-present` in CI to skip a missing script. A missing or invalid manifest still fails, and uapkg preserves the script's exit code.
  - Preview the command, arguments, shell, and working directory with `uapkg run test --dry-run`. Add `--json` to a listing or preview for machine-readable output. To pass a flag to the script itself, use `uapkg run test -- --json`.

  Scripts run from the selected manifest's directory using `exec.shell` and inherit your environment and terminal streams.
  `INIT_CWD` records where you invoked uapkg. Scripts can also read `UAPKG_PACKAGE_NAME`, `UAPKG_PACKAGE_VERSION`, `UAPKG_PACKAGE_KIND`, `UAPKG_PACKAGE_JSON`, and `UAPKG_SCRIPT_NAME`.

# @uapkg/lifecycle

## 1.9.2

### Patch Changes

- Updated dependencies [[`bb47d1e`](https://github.com/uapkg/uapkg/commit/bb47d1eca3af496f7be8826b7576931ebacf605d)]:
  - @uapkg/package-manifest-schema@1.9.2
  - @uapkg/common@1.9.2
  - @uapkg/config@1.9.2
  - @uapkg/diagnostics@1.9.2
  - @uapkg/installer@1.9.2
  - @uapkg/integration@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/package-manifest-schema@1.9.1
  - @uapkg/common@1.9.1
  - @uapkg/config@1.9.1
  - @uapkg/diagnostics@1.9.1
  - @uapkg/installer@1.9.1
  - @uapkg/integration@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.0
  - @uapkg/config@1.9.0
  - @uapkg/diagnostics@1.9.0
  - @uapkg/installer@1.9.0
  - @uapkg/integration@1.9.0
  - @uapkg/package-manifest-schema@1.9.0

## 1.8.3

### Patch Changes

- Updated dependencies [[`f627896`](https://github.com/uapkg/uapkg/commit/f6278969dcfb0b1d46835e074cbcc5e414e79f6f)]:
  - @uapkg/installer@1.8.3
  - @uapkg/common@1.8.3
  - @uapkg/config@1.8.3
  - @uapkg/diagnostics@1.8.3
  - @uapkg/integration@1.8.3
  - @uapkg/package-manifest-schema@1.8.3

## 1.8.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.2
  - @uapkg/config@1.8.2
  - @uapkg/diagnostics@1.8.2
  - @uapkg/installer@1.8.2
  - @uapkg/integration@1.8.2
  - @uapkg/package-manifest-schema@1.8.2

## 1.8.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.1
  - @uapkg/config@1.8.1
  - @uapkg/diagnostics@1.8.1
  - @uapkg/installer@1.8.1
  - @uapkg/integration@1.8.1
  - @uapkg/package-manifest-schema@1.8.1

## 1.8.0

### Patch Changes

- Updated dependencies [[`9ab2883`](https://github.com/uapkg/uapkg/commit/9ab288386ed034d31c41908e7955594a7a33fb70)]:
  - @uapkg/config@1.8.0
  - @uapkg/installer@1.8.0
  - @uapkg/common@1.8.0
  - @uapkg/diagnostics@1.8.0
  - @uapkg/integration@1.8.0
  - @uapkg/package-manifest-schema@1.8.0

## 1.7.6

### Patch Changes

- [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add exact-release permissions for plugin lifecycle scripts and Unreal host integration. Install direct native plugin references, run approved hooks from verified package bytes, and reconcile owned workspace edits across installs and removals. Package authors can generate files during prepack and pin a Node runtime. Pass offline mode through the launcher for lifecycle runtime selection.

  Commands that accept `--registry` use the `default` alias when the option is omitted. If the default registry contains the package and `uapkg.json` names another registry for it, the CLI lists the aliases to choose from.

  Managed Node runtimes refresh release keys from the official Node.js key repository and cache them for offline signature verification. A CLI with this updater can recognize newly authorized signers and revocations without a new UAPKG release.

  Parse Unreal C# rules when applying host integrations. Resolve inherited project targets, honor conditional compilation and using directive order, and give each package's constructor statements a separate local scope.

- Updated dependencies [[`51ad620`](https://github.com/uapkg/uapkg/commit/51ad62059fe69d741cadb1760522d5785401cd79), [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e)]:
  - @uapkg/diagnostics@1.7.6
  - @uapkg/installer@1.7.6
  - @uapkg/integration@1.7.6
  - @uapkg/common@1.7.6
  - @uapkg/config@1.7.6
  - @uapkg/package-manifest-schema@1.7.6

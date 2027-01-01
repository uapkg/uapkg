# @uapkg/node-version-manager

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

## 1.9.8

## 1.9.7

## 1.9.6

## 1.9.5

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.4

## 1.9.3

### Patch Changes

- Updated dependencies [[`d744b7b`](https://github.com/uapkg/uapkg/commit/d744b7b2041b8f0a3c610e6f8128fb14f17f4f9a)]:
  - @uapkg/common@1.9.3

## 1.9.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.2

## 1.9.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.1

## 1.9.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.9.0

## 1.8.3

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.3

## 1.8.2

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.2

## 1.8.1

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.1

## 1.8.0

### Patch Changes

- Updated dependencies []:
  - @uapkg/common@1.8.0

## 1.7.6

### Patch Changes

- [`2139934`](https://github.com/uapkg/uapkg/commit/21399340ab8e8088bcabaf3429a76dd5d90f405e) Thanks [@MaximDevoir](https://github.com/MaximDevoir)! - Add exact-release permissions for plugin lifecycle scripts and Unreal host integration. Install direct native plugin references, run approved hooks from verified package bytes, and reconcile owned workspace edits across installs and removals. Package authors can generate files during prepack and pin a Node runtime. Pass offline mode through the launcher for lifecycle runtime selection.

  Commands that accept `--registry` use the `default` alias when the option is omitted. If the default registry contains the package and `uapkg.json` names another registry for it, the CLI lists the aliases to choose from.

  Managed Node runtimes refresh release keys from the official Node.js key repository and cache them for offline signature verification. A CLI with this updater can recognize newly authorized signers and revocations without a new UAPKG release.

  Parse Unreal C# rules when applying host integrations. Resolve inherited project targets, honor conditional compilation and using directive order, and give each package's constructor statements a separate local scope.

- Updated dependencies []:
  - @uapkg/common@1.7.6

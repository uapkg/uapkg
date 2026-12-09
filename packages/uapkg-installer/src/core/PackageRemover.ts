import { changePluginTree, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import type { InstallPath } from '@uapkg/common-schema';
import { createDiskRemoveFailedDiagnostic, DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';

/**
 * Removes a package directory from disk.
 *
 * Scope is always `<manifestRoot>/<installPath>`; we never touch anything
 * outside this tree. Safe against partially-extracted state.
 */
export class PackageRemover {
  async remove(
    packageName: string,
    manifestRoot: string,
    installPath: InstallPath,
    previous: OwnedFiles,
    forget: () => Promise<void>,
  ): Promise<Result<void>> {
    const bag = new DiagnosticBag();
    try {
      const target = await workspaceInstallPath(manifestRoot, installPath);
      await changePluginTree(target, previous, undefined, forget, undefined, { workspace: manifestRoot, packageName });
      return ok(undefined);
    } catch (err) {
      bag.add(createDiskRemoveFailedDiagnostic(packageName, installPath as unknown as string, String(err)));
      return bag.toFailure();
    }
  }
}

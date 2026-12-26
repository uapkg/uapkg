import { createTemporaryDirectory } from '@uapkg/common';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstallPath } from '@uapkg/common-schema';
import { createExtractionFailedDiagnostic, DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import { extract as tarExtract } from 'tar';
import { changePluginTree, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';

/** Extract the verified archive in staging, then replace only package-owned files. */
export class PackageExtractor {
  async extract(
    packageName: string,
    tgzPath: string,
    manifestRoot: string,
    installPath: InstallPath,
    previous: OwnedFiles = Object.create(null),
    prepare?: (root: string) => Promise<Result<void> | void>,
    commit?: (files: OwnedFiles) => Promise<void>,
  ): Promise<Result<OwnedFiles>> {
    const bag = new DiagnosticBag();
    let tempDir: string | undefined;

    try {
      const targetAbs = await workspaceInstallPath(manifestRoot, installPath);
      tempDir = await createTemporaryDirectory(join(tmpdir(), 'uapkg-extract-'));
      await tarExtract({ file: tgzPath, cwd: tempDir, strip: 1 });
      await workspaceInstallPath(manifestRoot, installPath);
      const prepared = await prepare?.(tempDir);
      if (prepared && !prepared.ok) return prepared;
      return ok(
        await changePluginTree(targetAbs, previous, tempDir, commit, undefined, {
          workspace: manifestRoot,
          packageName,
        }),
      );
    } catch (err) {
      bag.add(createExtractionFailedDiagnostic(packageName, installPath as unknown as string, String(err)));
      return bag.toFailure();
    } finally {
      if (tempDir !== undefined) await this.cleanup(tempDir);
    }
  }

  private async cleanup(dir: string): Promise<void> {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
}

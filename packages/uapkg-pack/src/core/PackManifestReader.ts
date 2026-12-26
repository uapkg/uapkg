import fs from 'node:fs';
import path from 'node:path';
import {
  createManifestInvalidDiagnostic,
  createManifestReadErrorDiagnostic,
  fail,
  ok,
  type Result,
} from '@uapkg/diagnostics';
import { checkShardNamespaces, findWorkspace, shardAliases, type WorkspaceContext } from '@uapkg/package-manifest';
import {
  expandWorkspaceManifest,
  PLUGIN_MOUNT_MARKER,
  PublishedManifestSchema,
  toDependencyDeclaration,
} from '@uapkg/package-manifest-schema';
import type { PackManifest } from '#pack/contracts/PackTypes.ts';

interface PackInput {
  manifest: PackManifest;
  workspace?: WorkspaceContext;
  contents: Buffer;
}

/** Substitute only explicit protocols, preserving author metadata and unrelated declarations. */
function portableMemberManifest(
  workspace: WorkspaceContext,
  directory: string,
  contents: string,
  parsed: unknown,
): string {
  const member = workspace.members.find((item) => !path.relative(item.directory, directory));
  if (!member || member.contents !== contents)
    throw new Error('Workspace manifest changed during packing. Retry the command.');
  const expanded = expandWorkspaceManifest(member.original, workspace, 'pack');
  // Discovery already validated these exact bytes. Change the archive's parsed copy only.
  const output = parsed as PackManifest;
  let changed = false;
  for (const bucket of ['dependencies', 'peerDependencies'] as const) {
    for (const [name, source] of Object.entries(member.original[bucket] ?? {})) {
      if (source.workspace === undefined && source.catalog === undefined) continue;
      output[bucket]![name] = toDependencyDeclaration(expanded[bucket]![name]!);
      changed = true;
    }
  }
  return changed ? JSON.stringify(output, null, 2) + '\n' : contents;
}

export class PackManifestReader {
  async read(pluginRoot: string): Promise<Result<PackInput>> {
    const manifestPath = path.join(pluginRoot, 'uapkg.json');

    let source: string;
    let parsed: unknown;
    try {
      if (fs.lstatSync(path.join(pluginRoot, PLUGIN_MOUNT_MARKER), { throwIfNoEntry: false }))
        return fail([
          createManifestInvalidDiagnostic(manifestPath, [
            'Run pack in the original checkout instead of the installed plugin mount.',
          ]),
        ]);
      source = fs.readFileSync(manifestPath, 'utf8');
      parsed = JSON.parse(source);
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      return fail([createManifestReadErrorDiagnostic(manifestPath, details)]);
    }

    try {
      const physical = fs.realpathSync(pluginRoot);
      const workspace = await findWorkspace(physical);
      if (workspace && path.relative(workspace.root, physical)) {
        source = portableMemberManifest(workspace, physical, source, parsed);
      }
      const validated = PublishedManifestSchema.safeParse(parsed);
      if (!validated.success) {
        const issues = validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
        return fail([createManifestInvalidDiagnostic(manifestPath, issues)]);
      }

      const { name, dependencies } = validated.data;
      const declared = dependencies ?? {};
      checkShardNamespaces(name, Object.keys(declared), shardAliases(declared));
      return ok({ manifest: validated.data, workspace, contents: Buffer.from(source) }, workspace?.diagnostics);
    } catch (error) {
      return fail([
        createManifestInvalidDiagnostic(manifestPath, [error instanceof Error ? error.message : String(error)]),
      ]);
    }
  }
}

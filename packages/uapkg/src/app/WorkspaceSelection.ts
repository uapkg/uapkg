import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { ok } from '@uapkg/diagnostics';
import { findWorkspace, type WorkspaceContext, type WorkspaceMember } from '@uapkg/package-manifest';
import type { UAPKGCommandLine } from '#cli/cli/UAPKGCommandLine.ts';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';

export interface WorkspaceSelection {
  readonly context: WorkspaceContext;
  readonly member?: WorkspaceMember;
  readonly all: boolean;
}

/** Only commands that need project context should inspect workspace declarations. */
export async function selectWorkspace(line: UAPKGCommandLine): Promise<WorkspaceSelection | undefined> {
  if (
    ![
      'install',
      'add',
      'remove',
      'update',
      'why',
      'list',
      'outdated',
      'run',
      'pack',
      'permissions',
      'lifecycle-retry',
      'config',
      'registry',
    ].includes(line.command)
  )
    return;
  if (
    (line.command === 'run' && line.project) ||
    ((line.command === 'config' || line.command === 'registry') && line.scope === 'global')
  )
    return;
  const name = 'workspace' in line ? line.workspace : undefined;
  const all = 'workspaces' in line && line.workspaces === true;
  const context = await findWorkspace(line.cwd);
  if (!context) {
    if (name || all)
      throw new Error('Use --workspace or --workspaces from a project with workspaces or one of its members.');
    return;
  }
  if (all) return { context, all };
  if (name) {
    const member = context.members.find((item) => item.original.name === name);
    if (!member)
      throw new Error(`Unknown workspace member "${name}". Check workspaces in "${context.root}/uapkg.json".`);
    return { context, member, all };
  }
  const start = resolve(line.cwd);
  const containing = (dir: string) =>
    context.members
      .filter(({ directory }) => {
        const path = relative(directory, dir);
        return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
      })
      .sort((a, b) => b.path.length - a.path.length)[0];
  const member = containing(start) ?? (start !== context.root ? containing(await realpath(start)) : undefined);
  return { context, member, all };
}

/** Mutation inputs stay in author syntax. The resolver expands protocols later. */
export async function readSelectedManifest(root: CompositionRoot) {
  const member = root.selection?.member;
  return member ? ok(member.original) : root.packageManifest.readManifest();
}

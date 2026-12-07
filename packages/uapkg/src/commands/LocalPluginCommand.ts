import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { useForce } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import { DiagnosticBag, type Result } from '@uapkg/diagnostics';
import {
  checkoutDescriptor,
  LocalPluginLinks,
  pluginInstallPath,
  preservedPluginName,
  type PluginSwitchEffect,
} from '@uapkg/installer';
import { planWorkspaceIntegration } from '@uapkg/integration/runtime';
import { assertProjectPatchLocation, LockfileDiffer, LockfileWriter, readProjectPatch } from '@uapkg/package-manifest';
import { ProjectManifestSchema, splitPatchSelector, type Lockfile } from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { Command } from '#cli/commands/Command.ts';
import { projectFileReadError } from '#cli/commands/ProjectFileReadError.ts';
import { gitTrackedPluginFileCount } from '#cli/commands/ProjectGit.ts';

interface LocalPluginOptions {
  command: 'link' | 'unlink';
  packageName: string;
  checkout?: string;
  dryRun?: boolean;
  outputFormat?: 'json' | 'text';
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw projectFileReadError(result.diagnostics);
  return result.value;
}

async function readOptionalLock(cwd: string): Promise<string | null> {
  try {
    return await readFile(join(cwd, 'uapkg.lock'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Change just the selected checkout, preserving user-authored declarations and unknown fields. */
function manifestWithCheckout(original: string, name: string, local?: string): string {
  const raw = JSON.parse(original);
  const overrides = { ...raw.overrides };
  const old = Object.hasOwn(overrides, name) ? overrides[name] : undefined;
  if (old?.local === local) return original;
  const declaration = typeof old === 'string' ? { version: old } : { ...old };
  if (local) declaration.local = local;
  else delete declaration.local;
  if (Object.keys(declaration).length) overrides[name] = declaration;
  else delete overrides[name];
  if (Object.keys(overrides).length) raw.overrides = overrides;
  else delete raw.overrides;
  return JSON.stringify(raw, null, 2) + '\n';
}

function updatedLockText(original: string | null, previous: Lockfile | null, resolved: Lockfile): string {
  if (!original || !previous) return new LockfileWriter().serialize(resolved);
  const diff = new LockfileDiffer().diff(previous, resolved);
  if (!diff.added.length && !diff.updated.length && !diff.removed.length) return original;
  const raw = JSON.parse(original);
  const packages = { ...resolved.packages };
  for (const { name } of diff.unchanged) packages[name] = raw.packages[name];
  return JSON.stringify({ ...raw, ...resolved, packages }, null, 2) + '\n';
}

async function projectRelativeFolder(
  workspace: string,
  name: string,
  folder?: string,
  recorded?: string,
): Promise<string> {
  if (folder === undefined) {
    const specify = `Run "uapkg link ${name} <plugin-folder>" with the folder containing the plugin's .uplugin file.`;
    if (!recorded) throw new Error(`uapkg.json has no local folder for ${name}.\n${specify}`);
    const info = await stat(resolve(workspace, recorded)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (!info?.isDirectory())
      throw new Error(`uapkg.json links ${name} to "${recorded}", but there is no folder there.\n${specify}`);
    return recorded;
  }
  const absolute = resolve(workspace, folder);
  const path = relative(workspace, absolute);
  if (isAbsolute(path)) throw new Error(`The plugin folder "${absolute}" must be on the same drive as the project.`);
  return path.split(sep).join('/') || '.';
}

export class LocalPluginCommand implements Command {
  constructor(
    private readonly root: CompositionRoot,
    private readonly options: LocalPluginOptions,
  ) {}

  async execute(): Promise<number> {
    const { command, dryRun } = this.options;
    const preview: PluginSwitchEffect[] | undefined = dryRun ? [] : undefined;
    const projectFiles: string[] = [];
    const repair = command === 'link' && this.options.checkout === undefined;
    try {
      const name = PackageNameSchema.parse(this.options.packageName);
      const packages = this.root.packageManifest;
      const original = await readFile(join(this.root.cwd, 'uapkg.json'), 'utf8');
      const manifest = value(await packages.readManifest());
      if (manifest.kind !== 'project')
        throw new Error(`Run "uapkg ${command}" from a project whose uapkg.json contains "kind": "project".`);
      const links = new LocalPluginLinks();
      const override = manifest.overrides?.[name];
      if (command === 'unlink' && !override?.local && !(await links.hasState({ workspace: this.root.cwd, name }))) {
        this.report(name, name + ' is already unlinked.');
        return 0;
      }
      const requestedLocal =
        command === 'link'
          ? await projectRelativeFolder(this.root.cwd, name, this.options.checkout, override?.local)
          : undefined;
      const intent = ProjectManifestSchema.parse(JSON.parse(manifestWithCheckout(original, name, requestedLocal)));
      const originalLock = await readOptionalLock(this.root.cwd);
      const previous = value(await packages.readLockfileOptional());
      const lockfile = value(
        await packages.preparePluginOperation(
          intent,
          previous,
          name,
          (old) => this.root.installer.choosePluginRegistrySource(this.root.cwd, name, old, useForce()),
          command === 'unlink',
        ),
      );
      const detached = !Object.hasOwn(lockfile.packages, name);
      if (detached && command === 'link')
        throw new Error(`The project does not depend on "${name}". Add the package to uapkg.json before linking it.`);
      const lockText = updatedLockText(originalLock, previous, lockfile);
      const state = { workspace: this.root.cwd, name, force: useForce() };
      const save = async (local?: string, direct?: { descriptor: string; registryId: string }) => {
        if (
          (await readFile(join(this.root.cwd, 'uapkg.json'), 'utf8')) !== original ||
          (await readOptionalLock(this.root.cwd)) !== originalLock
        ) {
          throw new Error(`The project manifest or lockfile changed during ${command}. Retry the command.`);
        }
        if (local && local !== requestedLocal) {
          const actual = ProjectManifestSchema.parse(JSON.parse(manifestWithCheckout(original, name, local)));
          for (const path of Object.values(actual.patchedDependencies ?? {}))
            assertProjectPatchLocation(this.root.cwd, path, actual, lockfile, previous);
        }
        const edits = await planWorkspaceIntegration(
          {
            workspaceRoot: this.root.cwd,
            workspaceKind: 'project',
            complete: false,
            retainOwners: [],
            replaceDirectDependency: name,
            directPlugins:
              direct && Object.hasOwn(manifest.dependencies ?? {}, name)
                ? [{ owner: 'dependency/' + direct.registryId + '/' + name, pluginName: direct.descriptor }]
                : [],
            installedRoots: Object.keys(lockfile.packages).map((key) =>
              join(this.root.cwd, pluginInstallPath(key, lockfile, manifest)),
            ),
            integrations: [],
          },
          dryRun,
        );
        const files = edits.map((edit) => ({ name: edit.file, contents: edit.after, expected: edit.before }));
        const declaredLocal = repair ? requestedLocal : local;
        if (override?.local !== declaredLocal)
          files.push({
            name: 'uapkg.json',
            expected: original,
            contents: manifestWithCheckout(original, name, declaredLocal),
          });
        if (lockText !== originalLock) files.push({ name: 'uapkg.lock', expected: originalLock, contents: lockText });
        const patch = lockfile.packages[name]?.patch;
        if (
          command === 'unlink' &&
          patch &&
          (await readProjectPatch(this.root.cwd, patch.path)).digest !== patch.digest
        )
          throw new Error(
            `Patch "${patch.path}" changed during unlink. Retry "uapkg unlink ${name}" to apply the latest edits.`,
          );
        if (dryRun) projectFiles.push(...files.map((edit) => edit.name));
        else await links.saveGameEdits(state, files);
      };

      if (detached) {
        const result = await links.detach(state, () => save(), preview);
        if (dryRun) await save();
        const inactive = Object.keys(manifest.patchedDependencies ?? {}).filter(
          (key) => splitPatchSelector(key)?.name === name,
        );
        let message = `${dryRun ? 'Would unlink' : 'Unlinked'} ${name}. The project no longer depends on it.`;
        if (inactive.length)
          message += `\nThe project still has a patch for ${inactive.join(', ')}. Run "uapkg patch remove ${name}" to remove it.`;
        await this.reportSwitch(name, message, result.preservedPaths, result, preview, projectFiles);
        return 0;
      }
      const installPath = pluginInstallPath(name, lockfile, manifest);
      const where = installPath.toLowerCase();
      for (const other of Object.keys(lockfile.packages)) {
        if (other === name) continue;
        const otherPath = pluginInstallPath(other, lockfile, manifest);
        const there = otherPath.toLowerCase();
        if (where === there || where.startsWith(there + '/') || there.startsWith(where + '/'))
          throw new Error(
            `Install paths overlap: ${name} uses "${installPath}" and ${other} uses "${otherPath}".\nSet each plugin's path in uapkg.json to a separate folder.`,
          );
      }
      const target = { ...state, lockfile, installPath, manifest };
      let message: string;
      let alreadyLinked = false;
      let local = override?.local;
      let preservedPaths: string[];
      if (command === 'link') {
        const reference = await this.root.installer.getLinkReference(this.root.cwd, lockfile, name, manifest, true);
        await links.assertDescriptorAvailable(target, manifest, reference.descriptor);
        const linked = await links.link(
          { ...target, expectedDescriptor: reference.descriptor, upstream: reference.upstream },
          requestedLocal!,
          (path) => save(path, reference),
          preview,
        );
        if (dryRun) await save(linked.local, reference);
        local = repair ? requestedLocal : linked.local;
        preservedPaths = linked.preservedPaths;
        alreadyLinked = linked.linked && override?.local === local;
        message = alreadyLinked ? `${name} is already linked to ${local}.` : `Linked ${name} to ${local}.`;
        if (dryRun && !alreadyLinked) message = `Would link "${installPath}" to "${local}".`;
        if (dryRun && lockfile.packages[name].patch && !alreadyLinked)
          message += ` Would suspend "${lockfile.packages[name].patch.path}" while linked.`;
        else if (lockfile.packages[name].patch) message += ' The saved patch is suspended while linked.';
      } else {
        let restored: { descriptor: string; registryId: string } | undefined;
        const unlinked = await links.unlink(
          target,
          local,
          (use) =>
            this.root.installer.withLockedPluginSnapshot(
              this.root.cwd,
              lockfile,
              name,
              async (root, release) => {
                const descriptor = await checkoutDescriptor(root);
                await links.assertDescriptorAvailable(target, manifest, descriptor);
                restored = { descriptor, registryId: release.registryId };
                return use(root, release);
              },
              installPath,
              true,
            ),
          () => save(undefined, restored),
          preview,
        );
        if (dryRun) await save(undefined, restored);
        preservedPaths = unlinked.preservedPaths;
        message = `Unlinked ${name}. Installed ${name}@${lockfile.packages[name].git?.commit ?? lockfile.packages[name].version}${lockfile.packages[name].patch ? ' with its project patch' : ''}.`;
        if (dryRun) {
          const entry = lockfile.packages[name];
          message = `Would install ${name}@${entry.git?.commit ?? entry.version} in "${installPath}".`;
          if (entry.patch) message += ` Would apply "${entry.patch.path}".`;
        }
      }
      const details =
        command === 'link' ? { local, alreadyLinked, patchSuspended: !!lockfile.packages[name].patch } : {};
      if (command === 'link' && !alreadyLinked) {
        const count = await gitTrackedPluginFileCount(this.root.cwd, installPath);
        if (count) {
          message += `\nGit tracks ${count} ${count === 1 ? 'file' : 'files'} under "${installPath}". Run "uapkg unlink ${name}" before staging changes to this folder.`;
          Object.assign(details, { gitTrackedFiles: { path: installPath, count } });
        }
      }
      const patch = lockfile.packages[name].patch;
      if (dryRun)
        Object.assign(details, {
          installPath,
          ...(patch && { patch: { path: patch.path, action: command === 'link' ? 'suspend' : 'apply' } }),
        });
      await this.reportSwitch(name, message, preservedPaths, details, preview, projectFiles);
      return 0;
    } catch (error) {
      const diagnostics = new DiagnosticBag();
      diagnostics.addError('PLUGIN_LINK_FAILED', error instanceof Error ? error.message : String(error), {
        packageName: this.options.packageName,
      });
      if (this.options.outputFormat === 'json') this.root.json.emitError(command, diagnostics.all());
      else this.root.diagnostics.reportAll(diagnostics.all());
      return 1;
    }
  }

  private async reportSwitch(
    name: string,
    message: string,
    paths: string[],
    details: Record<string, unknown> = {},
    preview?: PluginSwitchEffect[],
    projectFiles: string[] = [],
  ) {
    if (preview) {
      for (const entry of preview) {
        if (entry.action === 'discard-edits' || entry.action === 'discard-copy') {
          message +=
            entry.action === 'discard-copy'
              ? `\nWould discard the copy of ${name} at "${entry.path}", including its contents.`
              : `\nWould discard these changes in "${entry.path}":`;
          const visible = entry.files.slice(0, 12);
          for (const file of visible) message += '\n  ' + file;
          if (visible.length < entry.files.length)
            message += `\n  ... and ${entry.files.length - visible.length} more. Add --json to list every file.`;
        } else if (entry.action === 'preserve')
          message += `\nWould keep ${entry.packageName ?? 'the files'} from "${entry.path}" at "${entry.destination}".`;
        else message += `\nWould remove the link at "${entry.path}". The folder "${entry.source}" keeps its contents.`;
      }
      if (projectFiles.length) message += '\nWould update ' + projectFiles.join(', ') + '.';
      Object.assign(details, { effects: preview, projectFiles });
    }
    if (paths.length) {
      const preserved = await Promise.all(
        paths.map(async (path) => ({ path, packageName: await preservedPluginName(this.root.cwd, path) })),
      );
      for (const { path, packageName } of preserved)
        message += packageName ? `\nKept ${packageName} at ${path}.` : `\nPreserved files at ${path}.`;
      details.preservedPaths = paths;
      details.preserved = preserved;
    }
    this.report(name, message, details);
  }

  private report(name: string, message: string, details: Record<string, unknown> = {}): void {
    if (this.options.outputFormat === 'json')
      this.root.json.emitSuccess(this.options.command, {
        packageName: name,
        ...(this.options.dryRun && { dryRun: true }),
        ...details,
        message,
      });
    else process.stdout.write(message + '\n');
  }
}

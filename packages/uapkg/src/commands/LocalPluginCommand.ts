import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { formatCliPathArgument, useForce } from '@uapkg/common';
import { DiagnosticBag, type Diagnostic, type Result } from '@uapkg/diagnostics';
import {
  checkoutDescriptor,
  describeSwitchEffects,
  LocalPluginLinks,
  DownloadFailure,
  PluginLinkDuplicateError,
  pluginInstallPath,
  protectLocalSources,
  preservedPluginName,
  shardLocations,
  switchRequiresForce,
  type PluginSwitchEffect,
} from '@uapkg/installer';
import { planWorkspaceIntegration } from '@uapkg/integration/runtime';
import {
  assertProjectPatchLocation,
  type LockfileDiff,
  LockfileDiffer,
  LockfileWriter,
  ManifestInstallWriter,
  ManifestReader,
  readProjectPatch,
} from '@uapkg/package-manifest';
import {
  ProjectManifestSchema,
  splitOverrideSelector,
  splitPatchSelector,
  type Lockfile,
  type ProjectManifest,
} from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { Command } from '#cli/commands/Command.ts';
import { projectFileReadError } from '#cli/commands/ProjectFileReadError.ts';
import { gitTrackedPluginFileCount } from '#cli/commands/ProjectGit.ts';

interface LocalPluginOptions {
  command: 'link' | 'unlink';
  packageName?: string;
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
  const declaration =
    typeof old === 'string' ? (old.startsWith('link:') ? { link: old.slice(5) } : { version: old }) : { ...old };
  if (declaration.link === local) return original;
  if (local) declaration.link = local;
  else delete declaration.link;
  if (Object.keys(declaration).length)
    overrides[name] = local && Object.keys(declaration).length === 1 ? 'link:' + local : declaration;
  else delete overrides[name];
  if (Object.keys(overrides).length) raw.overrides = overrides;
  else delete raw.overrides;
  return JSON.stringify(raw, null, 2) + '\n';
}

function updatedLockText(original: string | null, diff: LockfileDiff, resolved: Lockfile): string {
  if (!original) return new LockfileWriter().serialize(resolved);
  if (
    !diff.workspacesChanged &&
    !diff.shardsChanged &&
    !diff.added.length &&
    !diff.updated.length &&
    !diff.removed.length
  )
    return original;
  const raw = JSON.parse(original);
  const packages = { ...resolved.packages };
  for (const { name } of diff.unchanged) packages[name] = raw.packages[name];
  delete raw.workspaces;
  delete raw.shards;
  delete raw.rootShards;
  return new LockfileWriter().serialize({ ...raw, ...resolved, packages });
}

/** A plugin switch writes the resolved lock but only activates the selected plugin. */
function needsInstall(workspace: string, name: string, manifest: ProjectManifest, lock: Lockfile, diff: LockfileDiff) {
  if (
    diff.workspacesChanged ||
    diff.shardsChanged ||
    [...diff.added, ...diff.updated, ...diff.removed].some(
      (change) => change.name !== name || !isDeepStrictEqual(change.previous?.shards, change.current?.shards),
    )
  )
    return true;

  // A checkout can have a committed lockfile before the first install. Probe only declared paths.
  for (const other of Object.keys(lock.packages)) {
    if (other !== name && !existsSync(join(workspace, pluginInstallPath(other, lock, manifest)))) return true;
  }
  if (!lock.shards) return false;
  if (
    !existsSync(join(workspace, '.uapkg/state/shards/bindings.json')) ||
    !existsSync(join(workspace, 'Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs'))
  )
    return true;
  // A linked shard can omit some of its pinned children. Only check sources on active routes.
  const locations = shardLocations(lock.shards);
  const seen = new Set<string>();
  const missing = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    const location = locations.get(id);
    if (!location) return true;
    const shard = location.entry;
    if (manifest.overrides?.[shard.override ?? shard.name]?.link) return false;
    return (
      !existsSync(join(workspace, location.path, 'include/shard.h')) || Object.values(shard.shards ?? {}).some(missing)
    );
  };
  return [
    lock.rootShards,
    ...Object.values(lock.workspaces?.members ?? {}).map((entry) => entry.shards),
    ...Object.values(lock.packages).map((entry) => entry.shards),
  ].some((edges) => Object.values(edges ?? {}).some(missing));
}

async function recordedPluginFolder(workspace: string, name: string, recorded?: string) {
  const specify = `Run "uapkg link ${name} <plugin-folder>" with the folder containing the plugin's .uplugin file.`;
  if (!recorded) throw new Error(`uapkg.json has no local folder for ${name}.\n${specify}`);
  const info = await stat(resolve(workspace, recorded)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
  if (!info?.isDirectory())
    throw new Error(`uapkg.json links ${name} to "${recorded}", but there is no folder there.\n${specify}`);
  return recorded;
}

function projectRelativeFolder(workspace: string, folder: string) {
  const absolute = resolve(workspace, folder);
  const path = relative(workspace, absolute);
  if (isAbsolute(path)) throw new Error(`The plugin folder "${absolute}" must be on the same drive as the project.`);
  return path.split(sep).join('/') || '.';
}

async function packageNameFromFolder(workspace: string, local: string) {
  const source = resolve(workspace, local);
  const children = await readdir(source, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    throw new Error(`No plugin folder found at "${local}".\nUse the folder containing the plugin's .uplugin file.`);
  });
  const manifest = children.find((entry) => entry.name === 'uapkg.json');
  if (!manifest) {
    const argument = formatCliPathArgument(local) ?? '<plugin-folder>';
    throw new Error(
      `The folder "${local}" has no uapkg.json to identify the package.\nFrom the project folder, use the package name from the project's dependencies:\n  uapkg link <package-name> ${argument}`,
    );
  }
  if (!manifest.isFile()) throw new Error(`Expected a regular uapkg.json file in "${local}".`);
  const plugin = value(await new ManifestReader().read(source));
  if (plugin.kind === 'project')
    throw new Error(`"${local}/uapkg.json" describes a project. Use a plugin or shard folder.`);
  return plugin.name;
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
    let packageName = this.options.packageName;
    try {
      const folder =
        this.options.checkout === undefined ? undefined : projectRelativeFolder(this.root.cwd, this.options.checkout);
      if (packageName === undefined && folder !== undefined)
        packageName = await packageNameFromFolder(this.root.cwd, folder);
      const selector = packageName ?? '';
      const parsed = splitOverrideSelector(selector);
      if (!parsed) throw new Error('Expected a package name or version selector, such as common@^2.');
      const { name } = parsed;
      const packages = this.root.packageManifest;
      const original = await readFile(join(this.root.cwd, 'uapkg.json'), 'utf8');
      const manifest = value(await packages.readManifest());
      if (manifest.kind === 'project' && manifest.vendor && command === 'link')
        throw new Error(
          'Vendored projects cannot use temporary links. Use an in-project local: dependency or disable vendor in uapkg.json.',
        );
      if (manifest.kind !== 'project')
        throw new Error(`Run "uapkg ${command}" from a project whose uapkg.json contains "kind": "project".`);
      const links = new LocalPluginLinks();
      const override = manifest.overrides?.[selector];
      if (
        command === 'unlink' &&
        !override?.link &&
        (parsed.range || !(await links.hasState({ workspace: this.root.cwd, name })))
      ) {
        this.report(name, name + ' is already unlinked.');
        return 0;
      }
      const requestedLocal =
        command === 'link'
          ? (folder ?? (await recordedPluginFolder(this.root.cwd, selector, override?.link)))
          : undefined;
      const intent = ProjectManifestSchema.parse(JSON.parse(manifestWithCheckout(original, selector, requestedLocal)));
      const originalLock = await readOptionalLock(this.root.cwd);
      const previous = value(await packages.readLockfileOptional());
      let registrySource:
        | {
            registry: string;
            version: string;
            previousIntegrity: string;
            currentIntegrity: string;
            previousGitTree?: string;
            currentGitTree?: string;
            selected: 'previous' | 'resolved';
          }
        | undefined;
      const resolution = await packages.preparePluginOperation(
        intent,
        previous,
        name,
        async (old, current) => {
          const selected = await this.root.installer.choosePluginRegistrySource(this.root.cwd, name, old, useForce());
          if (dryRun)
            registrySource = {
              registry: current.registry,
              version: current.version,
              previousIntegrity: old.integrity,
              currentIntegrity: current.integrity,
              previousGitTree: old.gitTree,
              currentGitTree: current.gitTree,
              selected,
            };
          return selected;
        },
        command === 'unlink',
      );
      const lockfile = value(resolution);
      const diff = new LockfileDiffer().diff(previous, lockfile);
      const workspace = this.root.cwd;
      const shards = Object.values(lockfile.shards ?? {}).filter((entry) => entry.name === name);
      const selected = shards.filter((entry) => (entry.override ?? name) === selector);
      if (
        shards.length ||
        (!Object.hasOwn(lockfile.packages, name) &&
          Object.values(previous?.shards ?? {}).some((entry) => entry.name === name))
      ) {
        if (Object.hasOwn(lockfile.packages, name))
          throw new Error('Ambiguous source for ' + name + '. A plugin and a shard use the same name.');
        if (command === 'link' && !selected.length)
          throw new Error('No resolved shard matches ' + selector + '. Check the version and more specific overrides.');
        const changes = [
          {
            name: 'uapkg.json',
            contents: manifestWithCheckout(original, selector, requestedLocal),
            expected: original,
          },
          { name: 'uapkg.lock', contents: updatedLockText(originalLock, diff, lockfile), expected: originalLock },
        ].filter((file) => file.contents !== file.expected);
        const diagnostics = new DiagnosticBag();
        diagnostics.mergeArray(resolution.diagnostics);
        const warnings = await this.root.installer.refreshShardBindings(
          lockfile,
          previous,
          {
            manifestRoot: workspace,
            manifest: intent,
            commitFiles: (_, transaction) =>
              new ManifestInstallWriter().writeCapture(workspace, changes, async () => {}, undefined, transaction),
            dryRun,
            force: useForce(),
          },
          diagnostics,
        );
        for (const warning of warnings) diagnostics.addWarning('SHARD_MODIFIED', warning, {});
        const message =
          command === 'link'
            ? `${dryRun ? 'Would link' : 'Linked'} ${selector} to ${requestedLocal}.`
            : `${dryRun ? 'Would unlink' : 'Unlinked'} ${selector}.`;
        if (this.options.outputFormat === 'json')
          this.root.json.emitSuccess(
            command,
            {
              packageName: name,
              kind: 'shard',
              selector,
              message,
              ...(dryRun && { dryRun: true }),
              ...(requestedLocal && { link: requestedLocal, patchSuspended: selected.some((entry) => entry.patch) }),
              projectFiles: changes.map((file) => file.name),
            },
            diagnostics.all(),
          );
        else {
          this.root.diagnostics.reportAll(diagnostics.all());
          process.stdout.write(message + '\n');
        }
        return 0;
      }
      const activeSelector = lockfile.packages[name]?.override ?? name;
      if (command === 'unlink' && intent.overrides?.[activeSelector]?.link && activeSelector !== selector)
        throw new Error(
          `Removing "${selector}" would leave "${activeSelector}" linked. Run "uapkg unlink ${activeSelector}" or edit the overrides and run "uapkg install".`,
        );
      if (command === 'link' && activeSelector !== selector)
        throw new Error('No resolved plugin matches ' + selector + '. Check the version and more specific overrides.');
      if (lockfile.packages[name]?.local)
        throw new Error('A local dependency is already used in place. Change its declaration instead of linking it.');
      const { localSources } = await protectLocalSources(this.root.cwd, intent, lockfile, previous);
      const detached = !Object.hasOwn(lockfile.packages, name);
      if (detached && command === 'link')
        throw new Error(`The project does not depend on "${name}". Add the package to uapkg.json before linking it.`);
      const lockText = updatedLockText(originalLock, diff, lockfile);
      const installRequired = needsInstall(workspace, name, intent, lockfile, diff);
      const state = { workspace: this.root.cwd, name, selector, force: useForce() };
      const save = async (local?: string, direct?: { descriptor: string; registryId: string }) => {
        if (
          (await readFile(join(this.root.cwd, 'uapkg.json'), 'utf8')) !== original ||
          (await readOptionalLock(this.root.cwd)) !== originalLock
        ) {
          throw new Error(`The project manifest or lockfile changed during ${command}. Retry the command.`);
        }
        if (local && local !== requestedLocal) {
          const actual = ProjectManifestSchema.parse(JSON.parse(manifestWithCheckout(original, selector, local)));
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
              direct &&
              (Object.hasOwn(manifest.dependencies ?? {}, name) || Object.hasOwn(manifest.peerDependencies ?? {}, name))
                ? [{ owner: 'dependency/' + direct.registryId + '/' + name, pluginName: direct.descriptor }]
                : [],
            installedRoots: [
              ...localSources,
              ...Object.keys(lockfile.packages).map((key) =>
                join(this.root.cwd, pluginInstallPath(key, lockfile, manifest)),
              ),
            ],
            integrations: [],
          },
          dryRun,
        );
        const files = edits.map((edit) => ({ name: edit.file, contents: edit.after, expected: edit.before }));
        const declaredLocal = repair ? requestedLocal : local;
        if (override?.link !== declaredLocal)
          files.push({
            name: 'uapkg.json',
            expected: original,
            contents: manifestWithCheckout(original, selector, declaredLocal),
          });
        if (lockText !== originalLock) files.push({ name: 'uapkg.lock', expected: originalLock, contents: lockText });
        const patch = lockfile.packages[name]?.patch;
        if (
          command === 'unlink' &&
          patch &&
          (await readProjectPatch(this.root.cwd, patch.path)).digest !== patch.digest
        )
          throw new Error(
            `Patch "${patch.path}" changed during unlink. Retry "uapkg unlink ${selector}" to apply the latest edits.`,
          );
        if (dryRun) projectFiles.push(...files.map((edit) => edit.name));
        else await links.saveGameEdits(state, files);
      };

      if (detached) {
        const installPath = pluginInstallPath(
          name,
          previous && Object.hasOwn(previous.packages, name) ? previous : null,
          manifest,
        );
        const result = await links.detach({ ...state, installPath }, () => save(), preview);
        if (dryRun) await save();
        const inactive = Object.keys(manifest.patchedDependencies ?? {}).filter(
          (key) => splitPatchSelector(key)?.name === name,
        );
        let message = `${dryRun ? 'Would unlink' : 'Unlinked'} ${name}. The project no longer depends on it.`;
        if (inactive.length)
          message += `\nThe project still has a patch for ${inactive.join(', ')}. Run "uapkg patch remove ${name}" to remove it.`;
        return await this.reportSwitch(
          name,
          message,
          result.preservedPaths,
          result,
          preview,
          projectFiles,
          resolution.diagnostics,
          installRequired,
        );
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
      let local = override?.link;
      let preservedPaths: string[];
      const warnings = [...resolution.diagnostics];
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
        alreadyLinked = linked.linked && !linked.needsSync && override?.link === local;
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
        warnings.push(...unlinked.warnings);
        message = `Unlinked ${name}. Installed ${name}@${lockfile.packages[name].git?.commit ?? lockfile.packages[name].version}${lockfile.packages[name].patch ? ' with its project patch' : ''}.`;
        if (dryRun) {
          const entry = lockfile.packages[name];
          message = `Would install ${name}@${entry.git?.commit ?? entry.version} in "${installPath}".`;
          if (entry.patch) message += ` Would apply "${entry.patch.path}".`;
        }
      }
      const details =
        command === 'link' ? { link: local, alreadyLinked, patchSuspended: !!lockfile.packages[name].patch } : {};
      if (command === 'link' && !alreadyLinked) {
        const count = await gitTrackedPluginFileCount(this.root.cwd, installPath);
        if (count) {
          message += `\nGit tracks ${count} ${count === 1 ? 'file' : 'files'} under "${installPath}". Run "uapkg unlink ${selector}" before staging changes to this folder.`;
          Object.assign(details, { gitTrackedFiles: { path: installPath, count } });
        }
      }
      const patch = lockfile.packages[name].patch;
      if (dryRun)
        Object.assign(details, {
          installPath,
          ...(patch && { patch: { path: patch.path, action: command === 'link' ? 'suspend' : 'apply' } }),
        });
      if (registrySource) {
        message += `\nRegistry "${registrySource.registry}" changed the source for ${name}@${registrySource.version}. `;
        message +=
          registrySource.selected === 'resolved'
            ? 'With --force, uapkg would record the verified current registry source in uapkg.lock.'
            : 'This switch would use the verified cached archive. With --force, uapkg would verify and record the current registry source.';
        Object.assign(details, { registrySource });
      }
      // Switching a checkout can change the Unreal modules without changing the shard graph.
      const refreshIndex =
        !alreadyLinked &&
        !!lockfile.packages[name].shards &&
        existsSync(join(workspace, '.uapkg/state/shard-index-link.json'));
      return await this.reportSwitch(
        name,
        message,
        preservedPaths,
        details,
        preview,
        projectFiles,
        warnings,
        installRequired || refreshIndex,
      );
    } catch (error) {
      const diagnostics = new DiagnosticBag();
      if (error instanceof DownloadFailure) diagnostics.mergeArray(error.diagnostics);
      else if (error instanceof PluginLinkDuplicateError) diagnostics.add(error.diagnostic);
      else
        diagnostics.addError('PLUGIN_LINK_FAILED', error instanceof Error ? error.message : String(error), {
          ...(packageName && { packageName }),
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
    warnings: readonly Diagnostic[] = [],
    installRequired = false,
  ) {
    if (installRequired) {
      details.installRequired = true;
      message +=
        '\n' +
        (preview ? 'After switching, run' : 'Run') +
        ' "uapkg install" to finish installing project dependencies and refresh any shard bindings before building.';
    }
    if (preview) {
      message = [message, ...describeSwitchEffects(name, preview)].join('\n');
      if (projectFiles.length) message += '\nWould update ' + projectFiles.join(', ') + '.';
      Object.assign(details, { effects: preview, projectFiles });
      if (switchRequiresForce(preview) && !useForce()) {
        const diagnostics = new DiagnosticBag();
        diagnostics.addError(
          'PLUGIN_LINK_FAILED',
          'This switch requires --force. With --force:\n' +
            message +
            '\nTo make this switch, rerun with --force and omit --dry-run.',
          {
            ...details,
            packageName: name,
            dryRun: true,
            requiresForce: true,
          },
        );
        if (this.options.outputFormat === 'json') this.root.json.emitError(this.options.command, diagnostics.all());
        else this.root.diagnostics.reportAll(diagnostics.all());
        return 1;
      }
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
    this.report(name, message, details, warnings);
    return 0;
  }

  private report(
    name: string,
    message: string,
    details: Record<string, unknown> = {},
    warnings: readonly Diagnostic[] = [],
  ): void {
    if (this.options.outputFormat === 'json')
      this.root.json.emitSuccess(
        this.options.command,
        {
          packageName: name,
          ...(this.options.dryRun && { dryRun: true }),
          ...details,
          message,
        },
        warnings,
      );
    else {
      if (warnings.length) this.root.diagnostics.reportAll(warnings);
      process.stdout.write(message + '\n');
    }
  }
}

import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { useForce } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import { DiagnosticBag } from '@uapkg/diagnostics';
import {
  DownloadFailure,
  applyPluginPatch,
  assertVendorPatchReady,
  vendorPatchEdit,
  capturePluginPatch,
  describeGeneratedFiles,
  observePluginLink,
  pluginInstallPath,
  type PatchSelection,
  type PluginPatchChange,
} from '@uapkg/installer';
import {
  LockfileWriter,
  ManifestInstallWriter,
  assertPatchBase,
  assertProjectPatchLocation,
  lockedPatchTargets,
  patchHash,
  patchTreePath,
  readProjectPatch,
} from '@uapkg/package-manifest';
import {
  LockedPatchSchema,
  PATCHED_LOCKFILE_VERSION,
  SOURCE_LOCKFILE_VERSION,
  patchSelector,
  splitPatchSelector,
  type Lockfile,
} from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import { refreshPatchVendor } from '#cli/commands/VendorCommand.ts';
import {
  affectsShardBindings,
  describePatchUpdate,
  formatPatchBytes,
  previewBinaryPatchSizes,
  refreshShardBindings,
} from '#cli/commands/PatchUpdateSummary.ts';
import { availablePatchFilename } from '#cli/commands/PatchFilename.ts';
import { planPatchAttributes } from '#cli/commands/PatchGitAttributes.ts';
import { projectFileReadError } from '#cli/commands/ProjectFileReadError.ts';
import { projectLinkStatus } from '#cli/commands/PluginLinkStatus.ts';
import { printablePatchDiff, showSavedPatch } from '#cli/commands/ShowSavedPatch.ts';
import { patchCaptureSource } from '#cli/commands/PatchCaptureSource.ts';
import { removeSavedPatch } from '#cli/commands/RemoveSavedPatch.ts';

interface PatchOptions extends PatchSelection {
  readonly action: 'update' | 'status' | 'show' | 'remove';
  readonly packageName: string;
  readonly diff?: boolean;
  readonly dryRun?: boolean;
  readonly json?: boolean;
}

export class PatchCommand {
  constructor(
    private readonly root: CompositionRoot,
    private readonly options: PatchOptions,
  ) {}

  async execute(): Promise<number> {
    try {
      return await this.run();
    } catch (error) {
      if (error instanceof DownloadFailure) {
        if (this.options.json) this.root.json.emitError('patch', error.diagnostics);
        else this.root.diagnostics.reportAll(error.diagnostics);
        return 1;
      }
      return this.reportError(error instanceof Error ? error.message : String(error));
    }
  }

  private reportError(message: string, details: Record<string, unknown> = {}): number {
    const diagnostics = new DiagnosticBag();
    diagnostics.addError('PLUGIN_PATCH_FAILED', message, {
      packageName: this.options.packageName,
      action: this.options.action,
      ...details,
    });
    if (this.options.json) this.root.json.emitError('patch', diagnostics.all());
    else this.root.diagnostics.reportAll(diagnostics.all());
    return 1;
  }

  private async run(): Promise<number> {
    const { cwd, packageManifest } = this.root;
    const requested = splitPatchSelector(this.options.packageName);
    const name = requested?.name ?? PackageNameSchema.parse(this.options.packageName);
    if (this.options.diff && this.options.action !== 'status')
      throw new Error(`Use "uapkg patch status ${this.options.packageName} --diff" to review unsaved text changes.`);
    if (this.options.action === 'show') {
      if (this.options.include?.length || this.options.exclude?.length || this.options.binary) {
        throw new Error(
          `Patch ${this.options.action} uses the entire saved patch. Use "uapkg patch ${this.options.action} ${this.options.packageName}" without file selection flags.`,
        );
      }
      return showSavedPatch(this.root, name, !!this.options.json, requested?.revision);
    }
    if (this.options.action === 'remove' && this.options.binary)
      throw new Error(
        'Patch removal already includes saved binary files. Omit --binary and use --include or --exclude to choose files.',
      );
    const [manifestPath, lockPath] = await Promise.all([
      patchTreePath(cwd, 'uapkg.json'),
      patchTreePath(cwd, 'uapkg.lock'),
    ]);
    // Snapshot the expected bytes before parsing. The readers below supply diagnostic context for missing or invalid files.
    const [manifestText, lockText] = await Promise.allSettled([
      readFile(manifestPath, 'utf8'),
      readFile(lockPath, 'utf8'),
    ]);
    const [manifestResult, lockResult] = await Promise.all([
      packageManifest.readManifest(),
      this.options.action === 'remove' ? packageManifest.readLockfileOptional() : packageManifest.readLockfile(),
    ]);
    if (!manifestResult.ok) throw projectFileReadError(manifestResult.diagnostics);
    if (!lockResult.ok) throw projectFileReadError(lockResult.diagnostics);
    if (manifestText.status === 'rejected') throw manifestText.reason;
    const manifest = manifestResult.value;
    const lock = lockResult.value;
    if (manifest.kind !== 'project')
      throw new Error('Run this command from the project where the package is installed.');
    if (this.options.action === 'remove') {
      if (manifest.vendor) await assertVendorPatchReady(cwd, manifest, lock, name, requested?.revision);
      if (lockText.status === 'rejected' && (lockText.reason as NodeJS.ErrnoException).code !== 'ENOENT')
        throw lockText.reason;
      if ((lockText.status === 'fulfilled') !== !!lock)
        throw new Error(
          `uapkg.lock changed during patch removal. Retry "uapkg patch remove ${this.options.packageName}".`,
        );
      const removal = await removeSavedPatch(
        this.root,
        name,
        manifest,
        lock,
        manifestText.value,
        lockText.status === 'fulfilled' ? lockText.value : null,
        !!this.options.dryRun,
        this.options,
        requested?.revision,
      );
      if ('blocked' in removal && removal.blocked) return this.reportError(removal.message, removal);
      if (manifest.vendor && removal.removed) removal.message += await refreshPatchVendor(this.root);
      this.report(removal.message, [], removal);
      return 0;
    }
    if (lockText.status === 'rejected') throw lockText.reason;
    if (!lock) throw new Error('Run "uapkg install" to create uapkg.lock.');
    const targets = lockedPatchTargets(lock, name, requested?.revision);
    if (!targets.length)
      throw new Error(
        `${this.options.packageName} is missing from uapkg.lock.\nRun "uapkg install" to update the lockfile.`,
      );
    if (targets.length > 1) {
      const selectors = new Set(targets.map(({ entry }) => patchSelector(name, entry)));
      if (selectors.size < targets.length)
        throw new Error(`Multiple sources match ${name}. Resolve the source ambiguity before patching.`);
      throw new Error(`Choose the exact package to patch: ${[...selectors].join(', ')}.`);
    }
    const target = targets[0]!;
    const { entry } = target;
    if (entry.local) throw new Error('Local dependencies cannot be patched.');
    if (manifest.vendor && this.options.action === 'update')
      await assertVendorPatchReady(cwd, manifest, lock, name, requested?.revision);
    const selector = patchSelector(name, entry);
    const checkout = manifest.overrides?.[entry.override ?? name]?.link;
    if (target.kind === 'shard' && checkout) {
      const suspended = !!manifest.patchedDependencies?.[selector];
      const message = `${selector} is linked to "${checkout}".` + (suspended ? ' Its patch is suspended.' : '');
      if (this.options.action !== 'status')
        throw new Error(message + ` Run "uapkg unlink ${entry.override ?? name}" before patching.`);
      this.report(message, [], { linked: true, suspended, link: { configured: checkout } });
      return 0;
    }
    if (target.kind === 'plugin') {
      const installPath = pluginInstallPath(name, lock, manifest);
      const link = await observePluginLink(cwd, installPath, checkout);
      if (link) {
        const patch = manifest.patchedDependencies?.[selector];
        const message = await projectLinkStatus(cwd, name, installPath, checkout, link, patch);
        if (link.state === 'unreadable') throw new Error(message);
        if (this.options.action !== 'status') {
          if (link.state !== 'linked') throw new Error(message);
          throw new Error(
            `${name} is linked to the plugin folder "${checkout}". Patches are saved from the installed plugin.\nRun "uapkg unlink ${entry.override ?? name}", edit "${installPath}", then run "uapkg patch update ${name}".`,
          );
        }
        this.report(message, [], {
          linked: link.state === 'linked',
          suspended: link.state === 'linked' && !!patch,
          link: { ...link, installPath, configured: checkout },
        });
        return 0;
      }
    }
    const mapped = manifest.patchedDependencies ?? {};
    const declared = Object.hasOwn(mapped, selector) ? mapped[selector] : undefined;
    const otherSelector = Object.keys(mapped).find((key) => splitPatchSelector(key)?.name === name && key !== selector);
    if (target.kind === 'plugin' && otherSelector && lockedPatchTargets(lock, name).length === 1) {
      throw new Error(
        `uapkg.lock lists ${selector}, but uapkg.json has a patch for ${otherSelector}.\nUse a patch made for ${selector}, or run "uapkg patch remove ${name}" to remove the saved project patch.`,
      );
    }
    if (declared) assertProjectPatchLocation(cwd, declared, manifest, lock);
    const source = await patchCaptureSource(this.root, name, manifest, lock, target);
    const { base } = source;
    const saved = declared ? await readProjectPatch(cwd, declared) : undefined;
    if (saved) assertPatchBase(saved.base, base);
    const patchChanged =
      declared !== entry.patch?.path ||
      saved?.digest !== entry.patch?.digest ||
      (!!saved && base.registryId !== entry.patch?.registryId) ||
      !isDeepStrictEqual({ ...saved?.binaryDigests }, { ...entry.patch?.binaryDigests });
    return source.withSnapshot(async (pristine) => {
      const review = this.options.action === 'status' ? (this.options.diff ? 'diff' : 'status') : undefined;
      const captured = await capturePluginPatch(
        pristine,
        source.installedPath,
        base,
        saved?.text,
        this.options,
        review,
        target.kind,
      );
      const selected = captured.changes.some((change) => change.selected);
      if (manifest.vendor && this.options.action === 'update' && selected) {
        const excluded = captured.changes.find(
          (change) => !change.selected && (!change.generated || target.kind === 'shard'),
        );
        if (excluded)
          throw new Error(
            'Unsaved vendored edit at ' +
              excluded.path +
              '. Include it in this patch or save it separately and restore the file first.',
          );
      }
      const sizes =
        this.options.action === 'update' && this.options.dryRun
          ? previewBinaryPatchSizes(captured.changes, captured.files, selected ? captured.text : (saved?.text ?? ''))
          : undefined;
      const defaultFile = 'patches/' + selector.replace('/', '+') + '.patch';
      const file =
        declared ??
        (this.options.action === 'update' && selected && captured.files.length
          ? await availablePatchFilename(cwd, defaultFile, mapped, lock)
          : defaultFile);
      if (!declared && selected && this.options.action === 'update')
        assertProjectPatchLocation(cwd, file, manifest, lock);
      const updating = this.options.action === 'update' && !this.options.dryRun;
      const saving = updating && selected;
      const summary =
        this.options.action === 'update'
          ? describePatchUpdate(
              this.options.packageName,
              file,
              captured.changes,
              captured.files.length > 0,
              patchChanged,
              !!this.options.dryRun,
              this.options,
              target.kind,
            )
          : undefined;
      let message =
        summary?.message ??
        (captured.changes.length
          ? (target.kind === 'shard' ? 'Shard changes for ' : 'Plugin changes for ') + this.options.packageName
          : 'No unsaved changes for ' + name);
      if (!declared && file !== defaultFile) message += `\n"${defaultFile}" is already in use.`;
      for (const filter of captured.unmatchedFilters)
        message += `\n--${filter.option} "${filter.path}" matched no changed files.`;
      if (captured.unmatchedFilters.length && captured.changes.length)
        message += `\nRun "uapkg patch status ${name}" to see the changed package paths.`;
      let replacedPatchFiles: string[] | undefined;
      if (patchChanged) {
        const intent = saved ? `the patch in "${file}"` : `${name} without a patch`;
        if (this.options.action === 'update' && selected && (this.options.dryRun || !useForce())) {
          const overlap = await source.conflictingEdits(
            captured.changes.filter((change) => change.selected).map((change) => change.path),
            saved?.text,
          );
          if (overlap.length) {
            replacedPatchFiles = overlap;
            const impact = `With --force, the project patch would use your installed changes for:\n${replacedPatchFiles.map((path) => '  ' + path).join('\n')}`;
            const conflict = `The installed copy of "${overlap[0]!}" differs from ${saved ? `the patch in "${file}"` : 'the unpatched version selected in uapkg.json'}.`;
            if (this.options.dryRun) {
              message += '\n' + impact;
              if (!useForce())
                return this.reportError(conflict + '\n' + impact, {
                  dryRun: true,
                  requiresForce: true,
                  replacedPatchFiles,
                });
            } else {
              const retry =
                this.options.include?.length || this.options.exclude?.length || this.options.binary
                  ? 'Retry this command with the same file selection and --force'
                  : `Run "uapkg patch update ${this.options.packageName} --force"`;
              throw new Error(
                `${conflict}\n${retry} to save the selected installed files as the project patch. This replaces the patch changes for those files.`,
              );
            }
          }
        }
        if (this.options.action === 'status' || (!selected && captured.changes.length)) {
          message += `\nThe project now specifies ${intent}. Run "uapkg install" to apply it.`;
        }
      }
      const attributes =
        summary?.outcome === 'save' || (summary?.outcome === 'update-lockfile' && saved)
          ? await planPatchAttributes(cwd, file)
          : undefined;
      if (saving || (updating && patchChanged && captured.changes.length === 0)) {
        const nextMappings = { ...mapped };
        const nextEntry = { ...entry };
        let patchText = saved?.text;
        if (saving) patchText = captured.files.length ? captured.text : undefined;
        if (patchText !== undefined) {
          nextMappings[selector] = file;
          nextEntry.patch = LockedPatchSchema.parse({
            path: file,
            digest: patchHash(patchText),
            binaryDigests: captured.binaryDigests,
            ...(base.registryId ? { registryId: base.registryId } : {}),
          });
          await applyPluginPatch(pristine, patchText, base);
        } else {
          delete nextMappings[selector];
          delete nextEntry.patch;
        }
        let nextManifestText = manifestText.value;
        if (!isDeepStrictEqual(nextMappings, { ...mapped })) {
          const nextManifest = JSON.parse(manifestText.value);
          if (Object.keys(nextMappings).length) nextManifest.patchedDependencies = nextMappings;
          else delete nextManifest.patchedDependencies;
          nextManifestText = JSON.stringify(nextManifest, null, 2) + '\n';
        }
        const packages = target.kind === 'plugin' ? { ...lock.packages, [name]: nextEntry } : lock.packages;
        const nextLock: Lockfile = {
          ...lock,
          packages,
          ...(target.kind === 'shard' && {
            shards: { ...lock.shards, [target.id]: { ...target.entry, patch: nextEntry.patch } },
          }),
          lockfileVersion:
            lock.lockfileVersion >= SOURCE_LOCKFILE_VERSION
              ? lock.lockfileVersion
              : Object.values(packages).some((item) => item.patch)
                ? PATCHED_LOCKFILE_VERSION
                : 1,
        };
        const edits = [
          ...(saving || saved ? [{ name: file, contents: patchText ?? null, expected: saved?.text ?? null }] : []),
          ...(attributes ? [attributes.edit] : []),
          {
            name: 'uapkg.json',
            contents: nextManifestText,
            expected: manifestText.value,
          },
          { name: 'uapkg.lock', contents: new LockfileWriter().serialize(nextLock), expected: lockText.value },
        ];
        const written = await new ManifestInstallWriter().writeCapture(
          cwd,
          manifest.vendor ? [...edits, await vendorPatchEdit(cwd, edits)] : edits,
          async () => {
            await attributes?.verify();
            await source.record(nextEntry, pristine);
          },
          target.kind === 'plugin' ? name : undefined,
        );
        if (!written.ok) throw new Error(written.diagnostics.map((d) => d.message).join(' '));
        if (manifest.vendor) message += await refreshPatchVendor(this.root);
      }
      if (
        target.kind === 'shard' &&
        !manifest.vendor &&
        saving &&
        captured.changes.some(
          ({ path, selected, change }) => selected && change !== 'modified' && affectsShardBindings(path),
        )
      )
        message += refreshShardBindings;
      const gitAttributes = attributes?.edit.name;
      if (gitAttributes)
        message += this.options.dryRun
          ? `\nWould update ${gitAttributes} to keep the patch's line endings.`
          : `\nUpdated ${gitAttributes} to keep the patch's line endings. Commit it with ${file}, uapkg.json and uapkg.lock.`;
      this.report(message, sizes?.changes ?? captured.changes, {
        ...summary,
        path: file,
        saved: saving,
        ...(replacedPatchFiles && { replacedPatchFiles }),
        ...(captured.unmatchedFilters.length > 0 && { unmatchedFilters: captured.unmatchedFilters }),
        ...(gitAttributes ? { gitAttributes } : {}),
        ...(sizes && { estimatedPatchBytes: sizes.estimatedPatchBytes }),
      });
      return 0;
    });
  }

  private report(
    message: string,
    changes: readonly (PluginPatchChange & { readonly patchBytes?: number })[],
    fields: Record<string, unknown> & { retryCommand?: string; estimatedPatchBytes?: number },
  ): void {
    const { retryCommand, estimatedPatchBytes } = fields;
    if (this.options.json) {
      this.root.json.emitSuccess('patch', {
        packageName: this.options.packageName,
        action: this.options.action,
        changes,
        ...fields,
        message,
      });
      return;
    }
    process.stdout.write(message + '\n');
    const generated: string[] = [];
    for (const change of changes) {
      if (change.generated) {
        generated.push(change.path);
        continue;
      }
      const updated = this.options.action === 'update' && !this.options.dryRun;
      const label = change.selected ? (updated ? 'included' : 'include') : updated ? 'skipped' : 'exclude';
      const reason = retryCommand && change.includeWith === 'binary' ? '' : ' — ' + change.reason;
      const binaryLabel =
        change.patchBytes !== undefined
          ? ` (binary, ${formatPatchBytes(change.patchBytes)} in patch)`
          : change.binary
            ? ' (binary)'
            : '';
      process.stdout.write('  ' + label + ' ' + change.change + ' ' + change.path + binaryLabel + reason + '\n');
      if (change.diff) process.stdout.write(printablePatchDiff(change.diff));
    }
    if (generated.length) process.stdout.write('  Excluded ' + describeGeneratedFiles(generated) + '.\n');
    if (estimatedPatchBytes !== undefined)
      process.stdout.write(`Estimated size of the complete patch file: ${formatPatchBytes(estimatedPatchBytes)}.\n`);
    if (retryCommand)
      process.stdout.write(
        `To ${this.options.dryRun ? 'preview' : 'save'} the following selection, run:\n  ${retryCommand}\n`,
      );
  }
}

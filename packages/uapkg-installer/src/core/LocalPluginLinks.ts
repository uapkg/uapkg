import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  formatCliPathArgument,
  projectPreservedDirectory,
  projectStateDirectory,
  stateDirectoryExists,
} from '@uapkg/common';
import { InstallPathSchema, type PackageName } from '@uapkg/common-schema';
import { createDiagnostic, type Diagnostic } from '@uapkg/diagnostics';
import { ManifestInstallWriter, patchTreePath, readProjectPatch } from '@uapkg/package-manifest';
import { defaultPluginInstallPath, type ProjectManifest } from '@uapkg/package-manifest-schema';
import type { VerifiedRelease } from '#installer/contracts/InstallerTypes.ts';
import { PluginLinkDuplicateError, PluginLinkVisibility } from '#installer/core/PluginLinkVisibility.ts';
import { currentInstall } from '#installer/core/InstallContext.ts';
import { pluginMountInputs } from '#installer/core/PluginMountInputs.ts';
import { directoryLinkTarget } from '#installer/core/DirectoryLink.ts';
import {
  detachIsolatedLinks,
  hasIsolatedExtras,
  readIsolated,
  reconcileIsolated,
  recoverIsolated,
  stageIsolated,
  verifyIsolated,
  type IsolatedMount,
} from '#installer/core/IsolatedPlugin.ts';
import {
  activeOverride,
  checkoutDescriptor,
  entryIdentity,
  identifyCheckout,
  lockedPlugin,
  matchesReplacementPlugin,
  pluginInstallPath,
  readPluginPackageName,
  type LocalPluginTarget,
  type ReplacementPluginIdentity,
} from '#installer/core/LocalPluginCheckout.ts';
import {
  assertCleanPluginTree,
  changedPluginEntries,
  packageFiles,
  type OwnedFiles,
} from '#installer/core/ManagedPluginTree.ts';
import { protectedPatchPath } from '#installer/patch/ApplyPluginPatch.ts';
import {
  defaultPatchSelection,
  describeGeneratedFiles,
  isNewGeneratedFile,
  isPatchBinary,
} from '#installer/patch/CapturePluginPatch.ts';
import { installedReceiptPath, VerifiedReleaseStore } from '#installer/core/VerifiedReleaseStore.ts';
import { containsPath, workspaceInstallEntry, workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';
import { protectLocalSources, protectRecordedSources } from '#installer/core/LocalSources.ts';

type OperationTarget = Omit<LocalPluginTarget, 'lockfile'> & {
  lockfile?: LocalPluginTarget['lockfile'];
  selector?: string;
  dryRun?: boolean;
};

interface EntryPlan {
  identity?: string;
  symlink?: boolean;
  isolated?: IsolatedMount;
  files?: OwnedFiles;
  preserve?: boolean;
  discardEdits?: string[];
  saveCommand?: string;
  replacement?: ReplacementPluginIdentity;
}

export type PluginSwitchEffect =
  | { action: 'discard-edits'; path: string; files: string[]; saveCommand?: string }
  | { action: 'discard-copy'; path: string; files: string[] }
  | { action: 'preserve'; path: string; destination: string; packageName?: string; automatic?: true }
  | { action: 'remove-link'; path: string; source: string };

interface LinkReceipt {
  source: string;
  installPath: string;
  identity: string;
  descriptor: string;
  upstream?: string;
}

interface Transition {
  operation: 'link' | 'unlink' | 'detach';
  local: string;
  installPath: string;
  previous?: string;
  incoming: string;
  incomingGeneration?: string;
  previousGeneration?: string;
  previousInstallPath?: string;
  previousFiles?: OwnedFiles;
  discardPreviousEdits?: boolean;
  keepPrevious?: boolean;
  occupied?: string;
  keepOccupied?: boolean;
  previousCopy?: ReplacementPluginIdentity;
  occupiedCopy?: ReplacementPluginIdentity;
  preserved?: Record<string, string>;
  preservedOutsideState?: string[];
  incomingFiles?: OwnedFiles;
  managedReceipt: string | null;
  linkReceipt: string | null;
}

interface GameEdit {
  name: string;
  expected: string | null;
  contents: string | null;
}

function checkGameEdits(edits: unknown): asserts edits is GameEdit[] {
  if (!Array.isArray(edits)) throw new Error('The saved project edits are not a list.');
  for (const item of edits) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string')
      throw new Error('A saved project edit is missing its file name.');
    const edit = item as GameEdit;
    if (
      edit.name !== 'uapkg.json' &&
      edit.name !== 'uapkg.lock' &&
      edit.name !== '.uapkg/integration-ownership.json' &&
      !/^[^/\\:\0]+\.uproject$/i.test(edit.name)
    ) {
      throw new Error(
        `Cannot update "${edit.name}" while changing the plugin link. Only the project manifest, lockfile, Unreal project file, and integration ownership file can be updated.`,
      );
    }
    if (
      !(typeof edit.expected === 'string' || edit.expected === null) ||
      !(typeof edit.contents === 'string' || edit.contents === null)
    ) {
      throw new Error(`The saved link operation has invalid file contents for "${edit.name}".`);
    }
  }
}

async function commitGameEdits(workspace: string, edits: GameEdit[]) {
  if (!edits.length) return;
  const result = await new ManifestInstallWriter().writeCapture(workspace, edits, async () => {});
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
}

async function readOptional(path: string): Promise<string | null> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular state file: ' + path);
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeState(path: string, value: string | null) {
  if (value === null) return rm(path, { force: true });
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, value, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function writeReceipt(workspace: string, path: string, value: string | null) {
  await currentInstall(workspace)?.saveState(path, value);
  await writeState(path, value);
}

const stateParts = ['.uapkg', 'state', 'links'];

function stateDirectory(target: Pick<LocalPluginTarget, 'workspace' | 'name'>) {
  return join(target.workspace, ...stateParts, createHash('sha256').update(target.name).digest('hex'));
}

async function checkStateDirectory(target: Pick<LocalPluginTarget, 'workspace' | 'name'>, create: boolean) {
  const state = await projectStateDirectory(target.workspace, create ? 'write' : 'read');
  let dir = state;
  for (const part of ['links', createHash('sha256').update(target.name).digest('hex')]) {
    dir = join(dir, part);
    await stateDirectoryExists(dir, create);
  }
  await stateDirectoryExists(join(state, 'installed'), false);
  return dir;
}

function samePath(left: string, right: string) {
  return relative(resolve(left), resolve(right)) === '';
}

async function previousLinkPath(target: OperationTarget, destination: string, receipt: LinkReceipt) {
  const previous = await workspaceInstallEntry(target.workspace, InstallPathSchema.parse(receipt.installPath));
  if (samePath(previous, destination)) return previous;
  const physicalDestination = resolve(
    await realpath(target.workspace),
    relative(resolve(target.workspace), destination),
  );
  if (
    containsPath(receipt.source, physicalDestination) ||
    containsPath(physicalDestination, receipt.source) ||
    containsPath(previous, destination) ||
    containsPath(destination, previous)
  ) {
    throw new Error(
      `The install path "${target.installPath}" overlaps "${receipt.installPath}" or the plugin source folder "${receipt.source}".\nChoose a separate install path in uapkg.json.`,
    );
  }
  return previous;
}

function displayCommand(command: string) {
  const quote = command.includes('"') ? '`' : '"';
  return quote + command + quote;
}

function retrySelector(target: OperationTarget) {
  // A link-only selector can disappear from the new lockfile during unlink.
  const selector = target.selector ?? target.lockfile?.packages[target.name as PackageName]?.override ?? target.name;
  return /[\s<>|*^]/.test(selector) ? JSON.stringify(selector) : selector;
}

function commandFor(target: OperationTarget, operation: Transition['operation'], local: string, force = false) {
  const entry = target.lockfile?.packages[target.name as PackageName];
  const recorded = activeOverride(target.manifest, target.name, entry)?.link;
  const source =
    operation === 'link' && recorded !== local ? ' ' + (formatCliPathArgument(local) ?? '<plugin-folder>') : '';
  return displayCommand(
    `uapkg ${operation === 'detach' ? 'unlink' : operation} ${retrySelector(target)}${source}${force ? ' --force' : ''}${target.dryRun ? ' --dry-run' : ''}`,
  );
}

function occupiedDestination(
  target: OperationTarget,
  path: string,
  operation: Transition['operation'],
  local: string,
  preserve = false,
  folder?: { name?: string },
) {
  const pluginName = folder?.name;
  if (pluginName && pluginName !== target.name && operation !== 'detach') {
    const entry = target.lockfile && lockedPlugin(target.lockfile, target.name);
    const install = entry
      ? `install ${target.name}@${entry.git?.commit ?? entry.version}${entry.patch ? ' with its saved patch' : ''}`
      : `install ${target.name}`;
    const next = operation === 'link' ? `link ${target.name} to "${local}"` : install;
    return new Error(
      `"${path}" contains a different plugin named "${pluginName}".\nRun ${commandFor(target, operation, local, true)} to keep ${pluginName} in .uapkg/preserved/ and ${next}.`,
    );
  }
  const action = preserve
    ? 'to keep it in .uapkg/preserved and continue.'
    : 'to continue. uapkg discards matching plugin copies and keeps other files and folders in .uapkg/preserved.';
  const description = folder
    ? `uapkg could not identify the folder at "${path}" as a copy of ${target.name}.`
    : `A file or folder already exists at "${path}".`;
  return new Error(`${description}\nRun ${commandFor(target, operation, local, true)} ${action}`);
}

function relinkCommand(name: string, local: string, source: string) {
  return /^[\w./-]+$/.test(local) && !local.startsWith('-')
    ? `Run ${displayCommand(`uapkg link ${name} ${local}`)} from the project folder.`
    : `Run ${displayCommand(`uapkg link ${name} <plugin-folder>`)} from the project folder using "${source}" for <plugin-folder>.`;
}

async function readLinkMount(target: OperationTarget, path: string, receipt?: LinkReceipt) {
  const mount = await readIsolated(path);
  if (!mount) {
    if (receipt && (await entryIdentity(path)) === receipt.identity)
      throw new Error('Missing ownership marker for the development link at ' + path + '. Move it before retrying.');
    return;
  }
  if (
    mount.kind !== 'link' ||
    mount.name !== target.name ||
    (receipt && (receipt.identity !== mount.identity || !samePath(receipt.source, mount.source)))
  )
    throw new Error('The development link at ' + path + ' changed. Its contents were preserved.');
  return mount;
}

async function verifyLink(target: OperationTarget, path: string, receipt: LinkReceipt) {
  const mount = await readLinkMount(target, path, receipt);
  if (!mount) {
    const local = relative(await realpath(target.workspace), receipt.source)
      .split(sep)
      .join('/');
    throw new Error(
      'The development link at "' + path + '" changed.\n' + relinkCommand(retrySelector(target), local, receipt.source),
    );
  }
  await verifyIsolated(path, mount, true);
  return mount;
}

// State can be rebuilt only from a validated mount at this exact destination. The
// caller independently checks the requested checkout before updating a link.
async function restoreReceipt(target: OperationTarget, path: string, saved: string | null) {
  if (saved !== null) return JSON.parse(saved) as LinkReceipt;
  const mount = await readIsolated(path);
  if (mount?.kind !== 'link' || mount.name !== target.name) return;
  await verifyIsolated(path, mount);
  const descriptor = Object.keys(mount.files).find((file) => !file.includes('/') && /\.uplugin$/i.test(file));
  if (!descriptor) throw new Error('No recorded plugin descriptor at ' + path);
  return {
    identity: mount.identity,
    source: mount.source,
    installPath: target.installPath,
    descriptor: descriptor.slice(0, -'.uplugin'.length),
    upstream: undefined,
  } satisfies LinkReceipt;
}

export async function assertNoProtectedProjectData(path: string) {
  if (!(await lstat(path)).isDirectory()) return;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (['.git', '.uapkg'].includes(entry.name.toLowerCase()))
      throw new Error(
        `The folder "${path}" contains protected project data at "${child}". Choose a different plugin install path in uapkg.json.`,
      );
    if (entry.isDirectory() && !entry.isSymbolicLink()) await assertNoProtectedProjectData(child);
  }
}

// The entry keeps its identity across rename. An unchanged preview and switch can name the same destination.
async function preservedName(workspace: string, identity: string, original: string) {
  const directory = await projectPreservedDirectory(workspace, false);
  for (let collision = 0; ; collision++) {
    const hash = createHash('sha256')
      .update(JSON.stringify([identity, original, collision]))
      .digest('hex');
    const id = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join(
      '-',
    );
    const name = id + '-' + basename(original);
    if (!(await entryIdentity(join(directory, name)))) return name;
  }
}

async function keepEntry(target: OperationTarget, journal: Transition, slot: string, from: string, original: string) {
  const dir = stateDirectory(target);
  const work = join(dir, 'switch');
  await assertNoProtectedProjectData(from);
  const saved = (journal.preserved ??= {});
  if (!saved[slot]) {
    const identity = await entryIdentity(from);
    if (!identity) throw new Error('The entry disappeared before uapkg could preserve it: ' + from);
    saved[slot] = await preservedName(target.workspace, identity, original);
  }
  if (!journal.preservedOutsideState?.includes(slot)) {
    (journal.preservedOutsideState ??= []).push(slot);
    await writeState(join(work, 'journal.json'), JSON.stringify(journal));
  }
  const name = saved[slot];
  if (basename(name) !== name || !/^[a-f0-9-]{36}-[^/\\:\0]+$/i.test(name))
    throw new Error('Invalid preserved file name in the saved link operation.');
  const directory = await projectPreservedDirectory(target.workspace, true);
  const to = join(directory, name);
  if (await entryIdentity(to)) throw new Error(`A preserved entry already exists at "${to}".`);
  await rename(from, to);
}

function preservedPaths(journal: Transition) {
  return Object.entries(journal.preserved ?? {}).map(
    ([slot, name]) =>
      (journal.preservedOutsideState?.includes(slot) ? '.uapkg/preserved/' : '.uapkg/state/preserved/') + name,
  );
}

/** Identify the folder that was actually kept, including after an interrupted switch. */
export async function preservedPluginName(workspace: string, path: string): Promise<string | undefined> {
  const name = basename(path);
  const legacy = path === '.uapkg/state/preserved/' + name;
  if ((!legacy && path !== '.uapkg/preserved/' + name) || !/^[a-f0-9-]{36}-[^/\\:\0]+$/i.test(name)) return;
  try {
    const directory = legacy
      ? join(await projectStateDirectory(workspace, 'read'), 'preserved')
      : await projectPreservedDirectory(workspace, false);
    if (await stateDirectoryExists(directory, false)) return await readPluginPackageName(join(directory, name));
  } catch {
    // The switch has already completed. Its destination is still useful if identification fails.
  }
}

async function recoveryEdits(
  target: OperationTarget,
  journal: Transition,
  operation: Transition['operation'],
  local: string,
) {
  const work = join(stateDirectory(target), 'switch');
  const original = join(work, 'game-edits.json');
  const data = await readOptional(original);
  const checked = join(work, 'validated-edits.json');
  if (data === null) {
    const valid: unknown = JSON.parse((await readOptional(checked)) ?? '[]');
    checkGameEdits(valid);
    return valid;
  }
  let edits: unknown;
  try {
    try {
      edits = JSON.parse(data);
    } catch {
      throw new Error('The saved project edits are not valid JSON.');
    }
    checkGameEdits(edits);
    return edits;
  } catch (error) {
    if (!target.force)
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nRun ${commandFor(target, operation, local, true)} to keep the damaged record in .uapkg/preserved and skip its invalid edits.`,
        { cause: error },
      );
  }
  const valid: GameEdit[] = [];
  if (Array.isArray(edits))
    for (const edit of edits) {
      const entry: unknown = [edit];
      try {
        checkGameEdits(entry);
      } catch {
        continue;
      }
      valid.push(...entry);
    }
  // Save validated edits before moving the original record, so interrupted recovery can resume.
  await writeState(checked, JSON.stringify(valid));
  await keepEntry(target, journal, 'invalidEdits', original, original);
  return valid;
}

async function withLock<T>(dir: string, use: () => Promise<T>) {
  const name = 'claim-' + process.pid + '-' + randomUUID();
  const claim = join(dir, name);
  // Publish a unique claim before reading other claims. Concurrent callers may both retry,
  // but neither can delete a newer owner's lock when reclaiming a dead process's claim.
  await writeFile(claim, '', { flag: 'wx', mode: 0o600 });
  try {
    for (const other of await readdir(dir)) {
      const owner = /^claim-(\d+)-[a-f0-9-]+$/.exec(other);
      if (!owner || other === name) continue;
      try {
        process.kill(Number(owner[1]), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        await rm(join(dir, other), { force: true });
        continue;
      }
      throw new Error('Another plugin link operation is in progress. Retry after it finishes.');
    }
    return await use();
  } finally {
    await unlink(claim);
  }
}

export class ActivePluginLinkError extends Error {}

export async function withPluginLock<T>(workspace: string, name: string, use: () => Promise<T>) {
  return withLock(await checkStateDirectory({ workspace, name }, true), use);
}

/** Protect the physical directory for the full write, including the installed ownership receipt. */
export async function withManagedPluginEntry<T>(workspace: string, name: string, use: () => Promise<T>) {
  const dir = await checkStateDirectory({ workspace, name }, true);
  return withLock(dir, async () => {
    if ((await entryIdentity(join(dir, 'switch'))) || (await entryIdentity(join(dir, 'link.json')))) {
      throw new ActivePluginLinkError(
        `This project still has a local link recorded for ${name}.\nRun "uapkg unlink ${name}" to finish switching to the project dependency, then retry this command.`,
      );
    }
    return use();
  });
}

/** Stage physical mounts beside the switch journal. Their checkout never enters a cleanup tree. */
export class LocalPluginLinks {
  private readonly releases = new VerifiedReleaseStore();

  constructor(private readonly visibility?: PluginLinkVisibility) {}

  private async assertVisibleOnce(
    target: LocalPluginTarget,
    found: { descriptor: string; local: string },
    receipt?: LinkReceipt,
  ) {
    const visibility = this.visibility ?? new PluginLinkVisibility(target.workspace);
    const conflict = await visibility.check(target, found.descriptor, found.local, receipt?.installPath);
    if (conflict) throw new PluginLinkDuplicateError(conflict);
  }

  private async restoreWarning(
    target: LocalPluginTarget,
    descriptor: string,
    checkout: string,
    previousPath?: string,
  ): Promise<Diagnostic | undefined> {
    // Discovery is advisory during recovery. Ownership and release verification
    // still run independently and must succeed before anything is replaced.
    const visibility = this.visibility ?? new PluginLinkVisibility(target.workspace);
    try {
      return await visibility.check(target, descriptor, checkout, previousPath, 'warning');
    } catch (error) {
      return createDiagnostic(
        'PLUGIN_LINK_DISCOVERY_FAILED',
        'warning',
        `Could not check Unreal's search paths for another ${descriptor}.uplugin. ${String(error)}`,
        { packageName: target.name },
      );
    }
  }

  async retainedDescriptor(target: LocalPluginTarget, upstream: string): Promise<string | undefined> {
    const dir = await checkStateDirectory(target, false);
    const data = await readOptional(join(dir, 'link.json'));
    if (!data) return undefined;
    const receipt = JSON.parse(data) as LinkReceipt;
    if (receipt.upstream !== upstream) return undefined;
    const work = join(dir, 'switch');
    if (await entryIdentity(work)) return undefined;
    return receipt.descriptor;
  }

  async saveGameEdits(target: Pick<LocalPluginTarget, 'workspace' | 'name'>, edits: GameEdit[]) {
    if (!edits.length) return;
    checkGameEdits(edits);
    const work = join(stateDirectory(target), 'switch');
    // A process can exit between updating the host descriptor, its ownership ledger and the game manifest.
    if (await entryIdentity(work)) await writeState(join(work, 'game-edits.json'), JSON.stringify(edits));
    await commitGameEdits(target.workspace, edits);
  }

  async assertDescriptorAvailable(target: LocalPluginTarget, manifest: ProjectManifest, descriptor: string) {
    const name = descriptor.toLowerCase();
    for (const [other, entry] of Object.entries(target.lockfile.packages)) {
      if (other === target.name) continue;
      const installPath = pluginInstallPath(other, target.lockfile, manifest);
      const local = activeOverride(manifest, other, entry)?.link;
      let taken = entry.git?.descriptor?.toLowerCase() === name;
      if (entry.local) {
        taken = (await checkoutDescriptor(resolve(target.workspace, entry.local))).toLowerCase() === name;
      } else if (local) {
        // This lookup must not prevent recovery when several links have visible duplicates.
        const found = await this.inspect(
          { ...target, name: other, installPath, expectedDescriptor: undefined, force: false },
          local,
          'read',
        );
        taken ||= found.descriptor.toLowerCase() === name;
      } else {
        const path = await workspaceInstallPath(target.workspace, installPath);
        if (await entryIdentity(path)) {
          const files = await readdir(path, { withFileTypes: true });
          taken ||= files.some((file) => file.name.toLowerCase() === name + '.uplugin');
        }
      }
      if (taken)
        throw new Error('Unreal descriptor ' + descriptor + ' requested by both ' + other + ' and ' + target.name);
    }
  }

  async pendingRestore(target: LocalPluginTarget, preview = false) {
    const dir = await checkStateDirectory(target, false);
    const saved = await readOptional(join(dir, 'link.json'));
    const destination = await workspaceInstallEntry(target.workspace, target.installPath);
    const receipt = await restoreReceipt(target, destination, saved);
    if (!receipt) return;
    if (await entryIdentity(join(dir, 'switch')))
      throw new Error('Retry uapkg unlink ' + target.name + ' to finish the interrupted switch.');
    const origin = await previousLinkPath(target, destination, receipt);
    await verifyLink(target, origin, receipt);
    if (!samePath(origin, destination) && (await entryIdentity(destination)))
      throw new Error('Restore destination is occupied: ' + destination);
    const warning = preview
      ? await this.restoreWarning(
          target,
          lockedPlugin(target.lockfile, target.name).git?.descriptor ?? receipt.descriptor,
          relative(await realpath(target.workspace), receipt.source)
            .split(sep)
            .join('/'),
          receipt.installPath,
        )
      : undefined;
    return { identity: receipt.identity, warning };
  }

  async hasState(target: Pick<LocalPluginTarget, 'workspace' | 'name'>): Promise<boolean> {
    const dir = await checkStateDirectory(target, false);
    return !!((await entryIdentity(join(dir, 'switch'))) || (await entryIdentity(join(dir, 'link.json'))));
  }

  async inspect(
    target: LocalPluginTarget & { dryRun?: boolean },
    checkout: string,
    mode: 'activate' | 'read' = 'activate',
  ) {
    const found = await identifyCheckout(target, checkout);
    const dir = await checkStateDirectory(target, false);
    const saved = await readOptional(join(dir, 'link.json'));
    if (await entryIdentity(join(dir, 'switch'))) {
      throw new Error(
        `An earlier link operation for ${target.name} was interrupted. Retry ${commandFor(target, 'link', found.local)}.`,
      );
    }
    const receipt = await restoreReceipt(target, found.destination, saved);
    if (mode === 'activate') await this.assertVisibleOnce(target, found, receipt);
    const changedUpstream =
      receipt?.upstream && target.upstream && target.expectedDescriptor && receipt.upstream !== target.upstream;
    if (receipt && !changedUpstream && receipt.descriptor.toLowerCase() !== found.descriptor.toLowerCase()) {
      throw new Error(
        `${found.local} contains ${found.descriptor}.uplugin.\nUse the folder containing ${receipt.descriptor}.uplugin for ${target.name}.`,
      );
    }
    const origin = receipt ? await previousLinkPath(target, found.destination, receipt) : found.destination;
    const prior = await this.planEntry(target, origin, 'link', found.local, !receipt, receipt);
    if (!samePath(origin, found.destination)) {
      const other = await this.planEntry(target, found.destination, 'link', found.local, false);
      if (target.automatic && other.symlink) throw new Error('A link already occupies ' + found.destination);
    }
    if (target.automatic && prior.symlink)
      throw new Error(
        'The link at "' + origin + '" changed or does not match the declared checkout. Move it before retrying.',
      );
    if (!saved && prior.isolated && !samePath(prior.isolated.source, found.source))
      throw new Error('The mount at "' + origin + '" does not match the declared checkout. Move it before retrying.');
    if (prior.files && (await checkoutDescriptor(origin)).toLowerCase() !== found.descriptor.toLowerCase())
      throw new Error(
        'The installed plugin in "' + origin + '" uses a different .uplugin file than "' + found.local + '".',
      );
    const current =
      prior.isolated && samePath(origin, found.destination) && samePath(found.source, prior.isolated.source);
    if (!current && target.dryRun) await pluginMountInputs(found.source);
    const needsSync =
      current && prior.isolated ? await reconcileIsolated(target.workspace, origin, prior.isolated, true) : false;
    return {
      ...found,
      linked: !!current && !!saved && !(target.upstream && receipt?.upstream !== target.upstream),
      tracked: !!saved,
      needsSync,
      recoverIdentity: !saved && current ? prior.identity : undefined,
    };
  }

  private async planEntry(
    target: OperationTarget,
    path: string,
    operation: Transition['operation'],
    local: string,
    checkManaged: boolean,
    receipt?: LinkReceipt,
  ): Promise<EntryPlan> {
    const identity = await entryIdentity(path);
    if (!identity) return {};
    const info = await lstat(path);
    if (info.isSymbolicLink()) return { identity, symlink: true };
    if (info.isDirectory()) {
      const mount = await readLinkMount(target, path, receipt);
      if (mount) {
        if (!receipt) throw new Error('Unverified existing development mount at ' + path);
        await verifyIsolated(path, mount, operation === 'link');
        return { identity, isolated: mount };
      }
    }
    let owned = false;
    if (checkManaged && info.isDirectory()) {
      try {
        owned = await this.releases.canRemove(
          target.workspace,
          target.name as PackageName,
          target.installPath,
          identity,
        );
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
          !(error instanceof Error && error.message.includes('is not the installation recorded'))
        )
          throw error;
      }
    }
    if (owned) {
      const declaredName = await readPluginPackageName(path);
      if (declaredName && declaredName !== target.name) {
        if (!target.force && !target.dryRun)
          throw occupiedDestination(target, path, operation, local, true, { name: declaredName });
        await assertNoProtectedProjectData(path);
        return { identity, preserve: true };
      }
      const files = await this.releases.ownedFiles(target.workspace, target.name, target.installPath);
      const changed = await changedPluginEntries(path, files);
      if (!changed.length) return { identity, files };
      if (target.force) {
        await assertNoProtectedProjectData(path);
        return { identity, discardEdits: changed.map((entry) => entry.path) };
      }
      // A patch may have deleted a shipped file. Its recreation is still an edit, even in a build folder.
      const patchPath = target.lockfile && lockedPlugin(target.lockfile, target.name).patch?.path;
      const patchFiles =
        patchPath &&
        changed.some(
          (entry) => entry.kind === 'file' && isNewGeneratedFile(entry.path, Object.hasOwn(files, entry.path)),
        )
          ? (await readProjectPatch(target.workspace, patchPath).catch(() => undefined))?.files
          : undefined;
      const patched = new Set(patchFiles?.map((file) => file.path));
      const generated: string[] = [];
      const edits: string[] = [];
      const selected: string[] = [];
      let binary = false;
      let needsInclude = false;
      for (const { path: key, kind } of changed) {
        const managed = Object.hasOwn(files, key) || patched.has(key);
        if (kind === 'file' && isNewGeneratedFile(key, managed)) {
          // A suspended patch can be unavailable. Keep uncertain paths visible beside the other edits.
          if (patchPath && !patchFiles) edits.push(key);
          else generated.push(key);
          continue;
        }
        edits.push(key);
        const argument = formatCliPathArgument(key);
        if (!argument || protectedPatchPath(key) || (kind && kind !== 'file')) continue;
        const file = await patchTreePath(path, key).catch(() => undefined);
        if (!file) continue;
        selected.push(argument);
        needsInclude ||= !defaultPatchSelection(key, managed);
        binary ||= await isPatchBinary(key, kind ? file : undefined);
      }
      const alreadyLocal = activeOverride(
        target.manifest,
        target.name,
        target.lockfile?.packages[target.name as PackageName],
      )?.link;
      const flags = needsInclude ? selected.map((key) => ' --include ' + key).join('') : '';
      const patchCommand = displayCommand(
        `uapkg patch update ${target.name}${flags}${binary ? ' --include-binary-changes' : ''}`,
      );
      if (target.dryRun) {
        await assertNoProtectedProjectData(path);
        return {
          identity,
          discardEdits: changed.map((entry) => entry.path),
          ...(selected.length && !alreadyLocal ? { saveCommand: patchCommand } : {}),
        };
      }
      const lines: string[] = [];
      if (edits.length) lines.push(`Local changes in "${path}": ${edits.join(', ')}.`);
      if (generated.length) lines.push(`The installed plugin contains ${describeGeneratedFiles(generated)}.`);
      if (selected.length && !alreadyLocal) {
        lines.push(
          generated.length
            ? `Run ${patchCommand} to save the plugin edits.`
            : `Run ${patchCommand} to save those files as a patch, then retry ${commandFor(target, operation, local)}.`,
        );
      }
      const discard = !generated.length
        ? 'the installed edits'
        : edits.length
          ? 'the generated files and any unsaved plugin edits'
          : 'the generated files';
      lines.push(`To discard ${discard}, run ${commandFor(target, operation, local, true)}.`);
      throw new Error(lines.join('\n'));
    }
    const git = target.lockfile && lockedPlugin(target.lockfile, target.name).git;
    const descriptor = target.expectedDescriptor ?? git?.descriptor;
    if (info.isDirectory() && descriptor) {
      const replacement: ReplacementPluginIdentity = { name: target.name, descriptor };
      if (git?.plain) {
        replacement.plainFiles = await this.releases.recordedPlainFiles(
          target.workspace,
          target.name,
          relative(target.workspace, path),
          git,
        );
      }
      if (await matchesReplacementPlugin(path, replacement)) {
        await assertNoProtectedProjectData(path);
        if (!target.force && !target.dryRun)
          throw new Error(
            `A copy of ${target.name} already exists at "${path}".\nRun ${commandFor(target, operation, local, true)} to discard this copy and continue.`,
          );
        return { identity, replacement };
      }
    }
    if (!target.force && !target.dryRun)
      throw occupiedDestination(
        target,
        path,
        operation,
        local,
        !info.isDirectory() || !!descriptor,
        info.isDirectory() ? { name: await readPluginPackageName(path) } : undefined,
      );
    await assertNoProtectedProjectData(path);
    return { identity, preserve: true };
  }

  async link(
    target: LocalPluginTarget,
    checkout: string,
    commit?: (local: string) => Promise<void>,
    preview?: PluginSwitchEffect[],
  ) {
    // Validate the checkout before creating any game state.
    const validated = await identifyCheckout(target, checkout);
    const state = await checkStateDirectory(target, false);
    const previous = await readOptional(join(state, 'link.json'));
    await this.assertVisibleOnce(target, validated, previous ? JSON.parse(previous) : undefined);
    return this.runSwitch(target, 'link', validated.local, preview, async (dir, recovered) => {
      const save = async (local: string) => {
        if (commit) await withLock(dirname(dir), () => commit(local));
      };
      const context = { ...target, dryRun: !!preview };
      const found = await this.inspect(context, checkout, 'read');
      const record = async (identity: string) => {
        const receipt: LinkReceipt = {
          source: found.source,
          installPath: target.installPath,
          identity,
          descriptor: found.descriptor,
          upstream: target.upstream,
        };
        await verifyLink(target, found.destination, receipt);
        await writeReceipt(target.workspace, join(dir, 'link.json'), JSON.stringify(receipt));
      };
      if (found.recoverIdentity || found.linked) {
        if (!preview) {
          const active = await readLinkMount(target, found.destination);
          if (
            !active ||
            !samePath(active.source, found.source) ||
            (found.recoverIdentity && found.recoverIdentity !== active.identity)
          )
            throw new Error('The development mount changed during refresh: ' + found.destination);
          if (found.linked) {
            const data = await readOptional(join(dir, 'link.json'));
            if (!data) throw new Error('The development link receipt disappeared for ' + target.name);
            await verifyLink(target, found.destination, JSON.parse(data) as LinkReceipt);
          }
          await reconcileIsolated(target.workspace, found.destination, active);
          if (found.recoverIdentity) await record(active.identity);
          await save(found.local);
        }
        return { ...found, preservedPaths: recovered };
      }
      const saved = await this.switch(
        context,
        found.local,
        'link',
        async (incoming) => {
          await stageIsolated(incoming, found.destination, found.source, target.name);
          return record;
        },
        () => save(found.local),
        preview,
      );
      return { ...found, preservedPaths: [...recovered, ...saved] };
    });
  }

  async unlink(
    target: LocalPluginTarget,
    local: string | undefined,
    withSource: (use: (root: string, release: VerifiedRelease) => Promise<void>) => Promise<void>,
    commit: () => Promise<void>,
    preview?: PluginSwitchEffect[],
  ) {
    if (lockedPlugin(target.lockfile, target.name).local)
      throw new Error(`Cannot unlink local dependency ${target.name}. Change its local: path instead.`);
    return this.runSwitch(target, 'unlink', local ?? '', preview, async (dir, recovered) => {
      const warnings: Diagnostic[] = [];
      const save = () => withLock(dirname(dir), commit);
      const saved = await readOptional(join(dir, 'link.json'));
      const destination = await workspaceInstallEntry(target.workspace, target.installPath);
      const receipt = await restoreReceipt(target, destination, saved);
      if (target.restoreIdentity && receipt?.identity !== target.restoreIdentity)
        throw new Error('Development link receipt changed during install for ' + target.name);
      if (!receipt && !local) {
        if (!preview) await save();
        return { preservedPaths: recovered, warnings };
      }
      const game = await realpath(target.workspace);
      await withSource(async (root, release) => {
        const upstream = JSON.stringify([release.registryId, release.version, release.integrity]);
        const descriptor = await checkoutDescriptor(root);
        const checkout = local ?? relative(game, receipt!.source).split(sep).join('/');
        const conflict = await this.restoreWarning(target, descriptor, checkout, receipt?.installPath);
        if (conflict) warnings.push(conflict);
        if (
          receipt &&
          (!receipt.upstream || receipt.upstream === upstream) &&
          descriptor.toLowerCase() !== receipt.descriptor.toLowerCase()
        ) {
          throw new Error(
            'The staged managed plugin does not match the linked Unreal descriptor ' + receipt.descriptor,
          );
        }
        recovered.push(
          ...(await this.switch(
            { ...target, expectedDescriptor: descriptor, dryRun: !!preview },
            checkout,
            'unlink',
            async (incoming) => {
              await cp(root, incoming, { recursive: true, errorOnExist: true, force: false });
              const files = await packageFiles(incoming);
              return async () => {
                await this.releases.record(target.workspace, { ...release, installedPath: destination }, files);
                await writeReceipt(target.workspace, join(dir, 'link.json'), null);
              };
            },
            save,
            preview,
          )),
        );
      });
      return { preservedPaths: recovered, warnings };
    });
  }

  async detach(
    target: Pick<LocalPluginTarget, 'workspace' | 'name' | 'force'> & Partial<Pick<LocalPluginTarget, 'installPath'>>,
    commit: () => Promise<void>,
    preview?: PluginSwitchEffect[],
  ) {
    const base = {
      ...target,
      installPath: target.installPath ?? defaultPluginInstallPath(target.name),
      dryRun: !!preview,
    };
    return this.runSwitch(base, 'detach', '', preview, async (dir, recovered) => {
      const save = () => withLock(dirname(dir), commit);
      const saved = await readOptional(join(dir, 'link.json'));
      const receipt = saved
        ? (JSON.parse(saved) as LinkReceipt)
        : await restoreReceipt(base, await workspaceInstallEntry(base.workspace, base.installPath), null);
      if (!receipt) {
        if (!preview) await save();
        return { preservedPaths: recovered };
      }
      const operation = { ...base, installPath: InstallPathSchema.parse(receipt.installPath) };
      const kept = await this.switch(
        operation,
        '',
        'detach',
        async () => async () => {
          await writeReceipt(target.workspace, installedReceiptPath(target.workspace, target.name), null);
          await writeReceipt(target.workspace, join(dir, 'link.json'), null);
        },
        save,
        preview,
      );
      return { preservedPaths: [...recovered, ...kept] };
    });
  }

  private async runSwitch<T>(
    target: OperationTarget,
    operation: Transition['operation'],
    local: string,
    preview: PluginSwitchEffect[] | undefined,
    use: (dir: string, recovered: string[]) => Promise<T>,
  ) {
    const dir = await checkStateDirectory(target, !preview);
    if (preview) {
      if (await entryIdentity(join(dir, 'switch')))
        throw new Error(
          `An earlier link operation for ${target.name} is unfinished. Its result determines which files this switch would affect. Run ${commandFor({ ...target, dryRun: false }, operation, local)} to finish it, then retry the preview.`,
        );
      return use(dir, []);
    }
    return withLock(dir, async () => {
      const recovered = await this.recover(target, operation, local);
      const saved = await readOptional(join(dir, 'link.json'));
      const installPath = saved
        ? InstallPathSchema.parse((JSON.parse(saved) as LinkReceipt).installPath)
        : target.installPath;
      const origin = await workspaceInstallEntry(target.workspace, installPath);
      const mount = await readIsolated(origin);
      if (mount?.kind === 'link' && mount.name === target.name) await recoverIsolated(target.workspace, origin, mount);
      return use(dir, recovered);
    });
  }

  private async previewEntry(target: OperationTarget, path: string, plan: EntryPlan, effects: PluginSwitchEffect[]) {
    if (!plan.identity) return;
    const relativePath = relative(target.workspace, path).split(sep).join('/');
    if (plan.isolated) {
      const source =
        relative(await realpath(target.workspace), plan.isolated.source)
          .split(sep)
          .join('/') || '.';
      effects.push({ action: 'remove-link', path: relativePath, source });
      if (!(await hasIsolatedExtras(path, plan.isolated))) return;
    }
    if (plan.preserve || plan.isolated) {
      const name = await preservedName(target.workspace, plan.identity, relativePath);
      effects.push({
        action: 'preserve',
        path: relativePath,
        destination: '.uapkg/preserved/' + name,
        packageName: await readPluginPackageName(path),
        ...(plan.isolated ? { automatic: true as const } : {}),
      });
    } else if (plan.replacement) {
      // Name the files in the copy even when a project has no inventory for that directory.
      const files = (await changedPluginEntries(path, {})).map((entry) => entry.path);
      effects.push({ action: 'discard-copy', path: relativePath, files });
    } else if (plan.discardEdits) {
      effects.push({
        action: 'discard-edits',
        path: relativePath,
        files: plan.discardEdits,
        ...(plan.saveCommand && { saveCommand: plan.saveCommand }),
      });
    } else if (plan.symlink) {
      const link = await directoryLinkTarget(path);
      const source =
        relative(await realpath(target.workspace), link)
          .split(sep)
          .join('/') || '.';
      effects.push({ action: 'remove-link', path: relativePath, source });
    }
  }

  private async switch(
    target: OperationTarget,
    local: string,
    operation: Transition['operation'],
    prepare: (incoming: string) => Promise<(identity: string) => Promise<void>>,
    commit: () => Promise<void>,
    preview?: PluginSwitchEffect[],
  ) {
    const dir = stateDirectory(target);
    const work = join(dir, 'switch');
    const destination = await workspaceInstallEntry(target.workspace, target.installPath);
    const incoming = join(work, 'incoming');
    const previous = join(work, 'previous');
    const linkReceipt = await readOptional(join(dir, 'link.json'));
    const receipt = await restoreReceipt(target, destination, linkReceipt);
    const { check } = target.lockfile
      ? await protectLocalSources(target.workspace, target.manifest, target.lockfile)
      : await protectRecordedSources(target.workspace);
    check(target.installPath);
    if (receipt) check(receipt.installPath);
    const origin = receipt ? await previousLinkPath(target, destination, receipt) : destination;
    const prior: EntryPlan =
      operation === 'detach' && (!receipt || (await entryIdentity(origin)) !== receipt.identity)
        ? {}
        : await this.planEntry(target, origin, operation, local, !receipt, receipt);
    const before = prior.identity;
    const other = samePath(origin, destination)
      ? undefined
      : await this.planEntry(target, destination, operation, local, false);
    if (target.automatic) {
      if (target.restoreIdentity && (!prior.isolated || prior.identity !== target.restoreIdentity || other?.identity))
        throw new Error('Development link or destination changed during install for ' + target.name);
      if (other?.symlink || prior.symlink) throw new Error('Plugin link changed during install: ' + destination);
    }
    if (preview) {
      await this.previewEntry(target, origin, prior, preview);
      if (other) await this.previewEntry(target, destination, other, preview);
      return [];
    }
    if (operation !== 'detach') await mkdir(dirname(destination), { recursive: true });
    await mkdir(work);
    const install = currentInstall(target.workspace);
    let enrolled = false;
    let journal: Transition | undefined;
    try {
      const managedReceipt = await readOptional(installedReceiptPath(target.workspace, target.name));
      const activate = await prepare(incoming);
      const identity = operation === 'detach' ? 'detached' : await entryIdentity(incoming);
      if (!identity) throw new Error('Plugin disappeared during switch: ' + incoming);
      const staged = operation === 'link' ? await readIsolated(incoming, destination) : undefined;
      if (operation === 'link' && !staged) throw new Error('Staged plugin mount disappeared: ' + incoming);
      journal = {
        operation,
        incomingGeneration: staged?.generation,
        previousGeneration: prior.isolated?.generation,
        local,
        installPath: target.installPath,
        previousInstallPath: receipt?.installPath,
        previous: before,
        incoming: identity,
        previousFiles: prior.files,
        discardPreviousEdits: prior.discardEdits ? true : undefined,
        keepPrevious: prior.preserve,
        occupied: other?.identity,
        keepOccupied: other?.preserve,
        previousCopy: prior.replacement,
        occupiedCopy: other?.replacement,
        incomingFiles: operation === 'unlink' ? await packageFiles(incoming) : undefined,
        managedReceipt,
        linkReceipt,
      };
      await writeState(join(work, 'journal.json'), JSON.stringify(journal));
      if (install) {
        await install.enroll('link', target.name);
        enrolled = true;
      }
      if (before) {
        await rename(origin, previous);
        if ((await entryIdentity(previous)) !== before)
          throw new Error('Plugin directory changed during switch: ' + origin);
        if (prior.isolated) await verifyIsolated(previous, prior.isolated);
        if (prior.files) await assertCleanPluginTree(previous, prior.files);
        if (prior.preserve || prior.discardEdits || prior.replacement) await assertNoProtectedProjectData(previous);
      }
      if (other?.identity) {
        const occupied = join(work, 'occupied');
        await rename(destination, occupied);
        if ((await entryIdentity(occupied)) !== other.identity)
          throw new Error('Plugin install path changed during the operation: ' + destination);
        if (other.preserve || other.replacement) await assertNoProtectedProjectData(occupied);
      }
      await workspaceInstallEntry(target.workspace, target.installPath);
      if (operation !== 'detach') {
        if (await entryIdentity(destination)) {
          throw occupiedDestination(target, destination, operation, local);
        }
        await rename(incoming, destination);
      }
      if (operation !== 'detach' && (await entryIdentity(destination)) !== journal.incoming)
        throw new Error('Install destination changed: ' + destination);
      await activate(journal.incoming);
      await writeFile(join(work, 'prepared'), '', { flag: 'wx' });
      await commit();
      if (enrolled) return [];
      await writeFile(join(work, 'committed'), '', { flag: 'wx' });
    } catch (error) {
      if (enrolled) throw error;
      if (journal) await this.rollback(target, journal, operation, local);
      await rm(work, { recursive: true, force: true });
      if (journal && preservedPaths(journal).length)
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\nKept files at ${preservedPaths(journal).join(', ')}.`,
          { cause: error },
        );
      throw error;
    }
    await this.finish(target, journal);
    return preservedPaths(journal);
  }

  /** Automatic link switches share the install decision. Explicit link commands retain their own journal. */
  static async finishInstallLink(
    this: void,
    workspace: string,
    name: string,
    committed: boolean,
    check: (path: string) => void,
    preserved: string[],
    retired: string,
  ) {
    await withPluginLock(workspace, name, async () => {
      const work = join(stateDirectory({ workspace, name }), 'switch');
      if (!(await stateDirectoryExists(work, false))) return;
      const raw = await readOptional(join(work, 'journal.json'));
      if (!raw) throw new Error('Missing development link journal in ' + work);
      const journal = JSON.parse(raw) as Transition;
      const target = { workspace, name, installPath: InstallPathSchema.parse(journal.installPath) };
      check(target.installPath);
      if (journal.previousInstallPath) check(InstallPathSchema.parse(journal.previousInstallPath));
      const links = new LocalPluginLinks();
      if (committed) {
        const destination = await workspaceInstallEntry(workspace, target.installPath);
        if (journal.operation !== 'detach' && (await entryIdentity(destination)) !== journal.incoming)
          throw new Error(
            'The plugin destination changed during installation. Its contents were preserved at ' + destination,
          );
        await links.finish(target, journal, retired);
      } else {
        await links.rollback(target, journal, journal.operation, journal.local, true);
        await rename(work, retired);
      }
      preserved.push(...preservedPaths(journal));
    });
  }

  private async recover(target: OperationTarget, operation: Transition['operation'], local: string): Promise<string[]> {
    const work = join(stateDirectory(target), 'switch');
    if (!(await entryIdentity(work))) return [];
    await stateDirectoryExists(work, false);
    const data = await readOptional(join(work, 'journal.json'));
    if (data) {
      const journal = JSON.parse(data) as Transition;
      const { check } = target.lockfile
        ? await protectLocalSources(target.workspace, target.manifest, target.lockfile)
        : await protectRecordedSources(target.workspace);
      check(journal.installPath);
      if (journal.previousInstallPath) check(journal.previousInstallPath);
      const recorded = await recoveryEdits(target, journal, operation, local);
      const filesCommitted =
        !journal.preserved?.invalidEdits &&
        recorded.length > 0 &&
        (
          await Promise.all(
            recorded.map(async (edit) => (await readOptional(join(target.workspace, edit.name))) === edit.contents),
          )
        ).every(Boolean);
      const destination = await workspaceInstallEntry(target.workspace, InstallPathSchema.parse(journal.installPath));
      if (
        (await entryIdentity(join(work, 'prepared'))) &&
        (journal.operation === 'detach' || (await entryIdentity(destination)) === journal.incoming) &&
        ((await entryIdentity(join(work, 'committed'))) || filesCommitted)
      ) {
        await this.finish(target, journal);
        return preservedPaths(journal);
      }
      await this.rollback(target, journal, operation, local);
      await rm(work, { recursive: true, force: true });
      return preservedPaths(journal);
    }
    await rm(work, { recursive: true, force: true });
    return [];
  }

  private async rollback(
    target: OperationTarget,
    journal: Transition,
    operation: Transition['operation'],
    local: string,
    coordinated = false,
  ) {
    const dir = stateDirectory(target);
    const work = join(dir, 'switch');
    const destination = await workspaceInstallEntry(target.workspace, InstallPathSchema.parse(journal.installPath));
    const origin = await workspaceInstallEntry(
      target.workspace,
      InstallPathSchema.parse(journal.previousInstallPath ?? journal.installPath),
    );
    const preserveConflict = async (slot: string, path: string, original: string) => {
      if (coordinated)
        throw new Error(
          'The plugin changed during installation. Move the conflicting entry at "' +
            path +
            '" aside and retry "uapkg install".',
        );
      if (!(await lstat(path)).isSymbolicLink() && !target.force)
        throw occupiedDestination(target, path, operation, local, true);
      await keepEntry(target, journal, slot, path, original);
    };
    const id = await entryIdentity(destination);
    const discarded = join(work, 'discard');
    if (id === journal.incoming) {
      if (journal.incomingFiles && (await changedPluginEntries(destination, journal.incomingFiles)).length)
        await preserveConflict('editedInstall', destination, destination);
      else await rename(destination, discarded);
    }
    const discardedId = await entryIdentity(discarded);
    if (discardedId && discardedId === journal.incoming && journal.incomingGeneration) {
      await this.retireMount(target, journal, 'discard', discarded, journal.installPath, journal.incomingGeneration);
    }
    if (
      discardedId &&
      (discardedId !== journal.incoming ||
        (journal.incomingFiles && (await changedPluginEntries(discarded, journal.incomingFiles)).length))
    ) {
      await preserveConflict('changedEntry', discarded, destination);
    }
    for (const [slot, original] of [
      ['previous', origin],
      ['occupied', destination],
    ] as const) {
      const held = join(work, slot);
      const identity = await entryIdentity(held);
      if (!identity) continue;
      if (coordinated && identity !== journal[slot]) throw new Error('The saved plugin was replaced at ' + held);
      if (await entryIdentity(original)) await preserveConflict(slot + 'Conflict', original, original);
      await rename(held, original);
    }
    // The install journal rechecks and restores state files itself, and never applies link-command manifest edits.
    if (coordinated) return;
    await writeState(installedReceiptPath(target.workspace, target.name), journal.managedReceipt);
    await writeState(join(dir, 'link.json'), journal.linkReceipt);
    const edits =
      (await readOptional(join(work, 'game-edits.json'))) ?? (await readOptional(join(work, 'validated-edits.json')));
    if (edits) {
      const recorded: GameEdit[] = JSON.parse(edits);
      checkGameEdits(recorded);
      const restore: GameEdit[] = [];
      for (const edit of recorded) {
        const current = await readOptional(join(target.workspace, edit.name));
        if (current === edit.expected) continue;
        if (current !== edit.contents) continue; // Keep changes the user made after the operation began.
        restore.push({ name: edit.name, expected: current, contents: edit.expected });
      }
      await commitGameEdits(target.workspace, restore);
    }
  }

  /** Recheck the parked mount, including edits made after publication. No release cleanup may follow a checkout link. */
  private async retireMount(
    target: OperationTarget,
    journal: Transition,
    slot: string,
    path: string,
    original: string,
    generation: string,
  ) {
    const destination = await workspaceInstallEntry(target.workspace, InstallPathSchema.parse(original));
    const mount = await readIsolated(path, destination);
    if (!mount || mount.kind !== 'link' || mount.name !== target.name || mount.generation !== generation)
      throw new Error('Staged development mount changed. Its contents were preserved at ' + path);
    // The switch has committed. Save late edits to a held copy instead of
    // failing cleanup or discarding them. Link targets are rechecked separately.
    const extra = await hasIsolatedExtras(path, mount).catch(() => true);
    await detachIsolatedLinks(path, mount);
    if (extra) await keepEntry(target, journal, slot, path, original);
  }

  private async finish(target: OperationTarget, journal: Transition, retired?: string) {
    const work = join(stateDirectory(target), 'switch');
    for (const slot of ['previous', 'occupied'] as const) {
      const path = join(work, slot);
      const id = await entryIdentity(path);
      if (!id) continue;
      const original = slot === 'previous' ? (journal.previousInstallPath ?? journal.installPath) : journal.installPath;
      const keep = slot === 'previous' ? journal.keepPrevious : journal.keepOccupied;
      const copy = slot === 'previous' ? journal.previousCopy : journal.occupiedCopy;
      if (keep || id !== journal[slot]) await keepEntry(target, journal, slot, path, original);
      else if (slot === 'previous' && journal.previousGeneration)
        await this.retireMount(target, journal, slot, path, original, journal.previousGeneration);
      else if (copy) {
        // A staged folder can still be edited before commit or while a switch is interrupted.
        await assertNoProtectedProjectData(path);
        if (!(await matchesReplacementPlugin(path, copy))) await keepEntry(target, journal, slot, path, original);
      } else if (slot === 'previous' && journal.discardPreviousEdits) {
        await assertNoProtectedProjectData(path);
        const declaredName = await readPluginPackageName(path);
        if (declaredName && declaredName !== target.name) await keepEntry(target, journal, slot, path, original);
      } else if (slot === 'previous' && journal.previousFiles) {
        if ((await changedPluginEntries(path, journal.previousFiles)).length)
          await keepEntry(target, journal, slot, path, original);
      } else if ((await lstat(path)).isSymbolicLink()) await unlink(path);
      else await keepEntry(target, journal, slot, path, original);
    }
    if (retired) await rename(work, retired);
    else await rm(work, { recursive: true, force: true });
  }
}

export const finishInstallLink = LocalPluginLinks.finishInstallLink;

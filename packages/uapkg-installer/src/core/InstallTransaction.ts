import { randomUUID } from 'node:crypto';
import { readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { projectTransactionsDirectory, sha256, stateDirectoryExists } from '@uapkg/common';
import { InstallPathSchema, PackageNameSchema } from '@uapkg/common-schema';
import { transactionStep } from '@uapkg/diagnostics';
import { finishInstallPlugin } from '#installer/core/PluginTransaction.ts';
import { finishInstallMount } from '#installer/core/LocalPluginMounts.ts';
import { finishInstallRefresh, readIsolated } from '#installer/core/IsolatedPlugin.ts';
import { assertManifestSettled, recoverManifestTransactions } from '@uapkg/package-manifest';
import { finishInstallLink, withPluginLock } from '#installer/core/LocalPluginLinks.ts';
import { finishInstallShard } from '#installer/shards/ShardStore.ts';
import { assertNoShardInstall, rollbackInstallShards } from '#installer/shards/ShardTransaction.ts';
import { protectRecordedSources } from '#installer/core/LocalSources.ts';
import { regularText, type InstallStep } from '#installer/core/InstallContext.ts';
import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';

const journalName = /^install-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(\.finished)?$/;
const receipt =
  /^\.uapkg\/state\/(?:(?:installed|mounts|shard-receipts)\/[a-f0-9]{64}\.json|links\/[a-f0-9]{64}\/link\.json)$/;

async function undoState(
  directory: string,
  workspace: string,
  step: Extract<InstallStep, { kind: 'state' }>,
  check: (path: string) => void,
) {
  const { path, before, after } = step;
  if (
    typeof path !== 'string' ||
    (before !== null && typeof before !== 'string') ||
    (after !== null && (typeof after !== 'string' || !/^[a-f0-9]{64}$/.test(after)))
  )
    throw new Error('Invalid installation receipt journal.');
  const target = resolve(workspace, path);
  if (relative(workspace, target).split(sep).join('/') !== path) throw new Error('Invalid installation receipt path.');
  if (receipt.test(path)) {
    let parent = workspace;
    for (const part of path.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if (!(await stateDirectoryExists(parent, false))) break;
    }
  } else if (basename(target) === '.uapkg-mount.json') {
    const folder = InstallPathSchema.parse(path.slice(0, -'/.uapkg-mount.json'.length));
    check(folder);
    const mount = await readIsolated(await workspaceInstallPath(workspace, folder));
    if (!mount || !before || mount.identity !== JSON.parse(before).identity) {
      throw new Error('Mounted plugin root changed during recovery: ' + target);
    }
  } else throw new Error('Unexpected installation receipt at ' + target);
  const live = await regularText(target);
  if (live === before) return;
  if ((live === null ? null : sha256(live)) !== after)
    throw new Error('Installation state changed during recovery. Preserve the edits at ' + target);
  if (before === null) return unlink(target);
  const temp = receipt.test(path) ? join(directory, 'restore-' + randomUUID()) : target + '.' + randomUUID();
  try {
    await writeFile(temp, before, { flag: 'wx', mode: 0o600 });
    if ((await regularText(target)) !== live) throw new Error('Installation state changed: ' + target);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Recover the manifest first. Keep the generated journal until we have consumed its commit decision. */
export async function finishInstall(
  workspace: string,
  directory: string,
  preserved: string[],
  validate?: (path: string) => void,
) {
  const shardDir = join(dirname(directory), basename(directory).replace('install-', 'shards-'));
  const own = await regularText(join(directory, 'committed'));
  const hasShards = await stateDirectoryExists(shardDir, false);
  const generated = hasShards ? await regularText(join(shardDir, 'committed')) : null;
  if ((own !== null && own !== '') || (generated !== null && generated !== ''))
    throw new Error('Invalid installation commit marker.');
  const committed = own !== null || generated !== null;
  // The manifest may have published the decision but failed to retire its
  // own journal. Never remove the decision while that journal still needs it.
  if (own !== null) {
    try {
      await assertManifestSettled(workspace);
    } catch (cause) {
      throw new Error(
        'Installation committed, but a manifest transaction is unfinished. Run "uapkg install" to finish recovery.',
        { cause },
      );
    }
  }
  const pending = (await readdir(directory)).filter((n) => /^\d{9}\.json$/.test(n)).sort();
  if (!committed) pending.reverse();
  if (pending.length) {
    const check = validate ?? (await protectRecordedSources(workspace, true)).check;
    for (const file of pending) {
      const path = join(directory, file);
      const step: InstallStep = JSON.parse((await regularText(path)) ?? 'null');
      switch (step?.kind) {
        case 'plugin':
          await finishInstallPlugin(workspace, step.name, committed, check, withPluginLock);
          break;
        case 'mount':
        case 'refresh':
        case 'link': {
          const finish = { mount: finishInstallMount, refresh: finishInstallRefresh, link: finishInstallLink }[
            step.kind
          ];
          // Retire a completed child journal in a single rename. A crash during recursive cleanup must
          // never leave a half-deleted journal that a future install could mistake for an active switch.
          await finish(workspace, PackageNameSchema.parse(step.name), committed, check, preserved, path + '.done');
          break;
        }
        case 'shard':
          await finishInstallShard(workspace, step, committed, check);
          break;
        case 'state':
          if (!committed)
            await transactionStep(
              {
                participant: 'installation',
                phase: 'rollback',
                operation: 'restore the installation receipt',
                filePath: typeof step.path === 'string' ? resolve(workspace, step.path) : path,
                journalPath: directory,
              },
              () => undoState(directory, workspace, step, check),
            );
          break;
        default:
          throw new Error('Invalid installation journal entry: ' + path);
      }
      // A resumed rollback must never replay an earlier edit over an already restored one.
      await unlink(path);
    }
  }
  // Keep the parent discoverable even after its last numbered step was undone.
  // The lockfile or generated outputs may still need their own backups restored.
  if (!committed) {
    await assertManifestSettled(workspace);
    if (hasShards) await rollbackInstallShards(workspace, shardDir);
  }
  await transactionStep(
    {
      participant: 'installation',
      phase: 'cleanup',
      operation: committed ? 'retire the committed installation journal' : 'retire the installation journal',
      filePath: directory + '.finished',
      sourcePath: directory,
      journalPath: directory,
    },
    () => rename(directory, directory + '.finished'),
  );
  await rm(directory + '.finished', { recursive: true, force: true }).catch(() => {});
  return committed;
}

/** Local generation and previews may inspect pending work but must never replay it. */
export async function assertInstallationSettled(workspace: string) {
  const root = await projectTransactionsDirectory(workspace, false);
  if (!(await stateDirectoryExists(root, false))) return;
  const names = await readdir(root);
  if (names.some((name) => journalName.test(name) && !name.endsWith('.finished')))
    throw new Error('An installation is unfinished. Run "uapkg install" to recover it.');
  // Standalone manifest writes and interrupted rollbacks can outlive the parent.
  await assertManifestSettled(workspace);
  await assertNoShardInstall(root, names);
}

export async function recoverInstallTransactions(workspace: string, preview = false) {
  if (preview) return assertInstallationSettled(workspace);
  const root = await projectTransactionsDirectory(workspace, false);
  if (!(await stateDirectoryExists(root, false))) return;
  for (const file of await readdir(root)) {
    const match = journalName.exec(file);
    if (!match) continue;
    const directory = join(root, file);
    if (!(await stateDirectoryExists(directory, false))) continue;
    if (match[1]) await rm(directory, { recursive: true, force: true }).catch(() => {});
    else {
      await recoverManifestTransactions(workspace);
      await finishInstall(workspace, directory, []);
    }
  }
}

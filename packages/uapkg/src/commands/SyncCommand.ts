import { DiagnosticBag, TransactionFailure } from '@uapkg/diagnostics';
import { syncShards, PluginMountSyncError } from '@uapkg/installer';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { UAPKGOutputFormat } from '#cli/cli/UAPKGCommandLine.ts';

/** Refresh generated outputs and plugin mounts using the already installed project graph. */
export async function syncCommand(
  root: CompositionRoot,
  outputFormat: UAPKGOutputFormat,
  index?: boolean,
): Promise<number> {
  const diagnostics = new DiagnosticBag();
  try {
    const summary = await syncShards(root.cwd, {
      indexing: index ?? root.config.get('install.shardIndexing') !== false,
      diagnostic: (item) => diagnostics.add(item),
      warn: (message) => diagnostics.addWarning('SHARD_INDEX_UNAVAILABLE', message, {}),
    });
    if (outputFormat === 'json') root.json.emitSuccess('sync', summary, diagnostics.all());
    else {
      root.diagnostics.reportAll(diagnostics.all());
      const count = (n: number, label: string) => n + ' ' + label + (n === 1 ? '' : 's');
      if (summary.mounts) process.stdout.write('Refreshed ' + count(summary.mounts, 'plugin mount') + '.\n');
      process.stdout.write(
        `Refreshed ${count(summary.shards, 'shard')} and ${count(summary.runtimes, 'runtime shard')} for ${count(summary.consumers, 'consumer')}.\n`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof TransactionFailure) {
      // Offline generation has no installation commit. Keep the sync code and each operation's details.
      for (const item of error.diagnostics)
        diagnostics.addError('SHARD_SYNC_FAILED', item.message, item.data, item.hint);
    } else if (error instanceof PluginMountSyncError && error.diagnostics) diagnostics.mergeArray(error.diagnostics);
    else
      diagnostics.addError(
        error instanceof PluginMountSyncError ? 'PLUGIN_MOUNT_SYNC_FAILED' : 'SHARD_SYNC_FAILED',
        error instanceof Error ? error.message : String(error),
        {},
      );
    if (outputFormat === 'json') root.json.emitError('sync', diagnostics.all());
    else root.diagnostics.reportAll(diagnostics.all());
    return 1;
  }
}

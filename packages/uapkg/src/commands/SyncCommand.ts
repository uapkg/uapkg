import { DiagnosticBag } from '@uapkg/diagnostics';
import { syncShards } from '@uapkg/installer';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { UAPKGOutputFormat } from '#cli/cli/UAPKGCommandLine.ts';

/** Rebuild only generated outputs using the already installed project graph. */
export async function syncCommand(root: CompositionRoot, outputFormat: UAPKGOutputFormat): Promise<number> {
  const diagnostics = new DiagnosticBag();
  try {
    const summary = await syncShards(root.cwd, {
      indexing: root.config.get('install.shardIndexing') !== false,
      diagnostic: (item) => diagnostics.add(item),
      warn: (message) => diagnostics.addWarning('SHARD_INDEX_UNAVAILABLE', message, {}),
    });
    if (outputFormat === 'json') root.json.emitSuccess('sync', summary, diagnostics.all());
    else {
      root.diagnostics.reportAll(diagnostics.all());
      const count = (n: number, label: string) => n + ' ' + label + (n === 1 ? '' : 's');
      process.stdout.write(
        `Refreshed ${count(summary.shards, 'shard')} and ${count(summary.runtimes, 'runtime shard')} for ${count(summary.consumers, 'consumer')}.\n`,
      );
    }
    return 0;
  } catch (error) {
    diagnostics.addError('SHARD_SYNC_FAILED', error instanceof Error ? error.message : String(error), {});
    if (outputFormat === 'json') root.json.emitError('sync', diagnostics.all());
    else root.diagnostics.reportAll(diagnostics.all());
    return 1;
  }
}

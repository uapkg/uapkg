import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Experiments, manifestContext } from '@uapkg/common-schema';
import { ManifestReader } from '@uapkg/package-manifest';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { UAPKGOutputFormat } from '#cli/cli/UAPKGCommandLine.ts';

export async function listExperiments(root: CompositionRoot, format: UAPKGOutputFormat) {
  const folder = root.config.manifestRoot;
  const file = join(folder, 'uapkg.json');
  const selected = existsSync(file) ? await new ManifestReader().read(folder) : undefined;
  if (selected && !selected.ok) {
    if (format === 'json') root.json.emitError('experimental', selected.diagnostics);
    else root.diagnostics.reportAll(selected.diagnostics);
    return 1;
  }
  const view = manifestContext(selected?.value ?? {});
  const experiments = Object.values(Experiments).map((e) => ({
    ...e,
    enabled: view.experiments.has(e),
    defaultEnabled: false,
  }));
  const data = { action: 'list', manifest: selected ? file : null, experiments };
  if (format === 'json') root.json.emitSuccess('experimental', data, []);
  else
    process.stdout.write(
      [
        'Experimental features',
        data.manifest ?? 'No manifest found. Showing defaults.',
        ...experiments.map(
          (e) =>
            '\n  ' +
            e.id +
            '  ' +
            (e.enabled ? 'enabled' : 'disabled') +
            '\n    ' +
            e.description +
            (e.propagation === 'dependency-chain'
              ? '\n    Requires opt-in on every dependency path to the project.'
              : '') +
            '\n    ' +
            e.warning +
            '\n    ' +
            e.documentation,
        ),
        '\nExperiments are unstable, may be removed and are not recommended for production projects.\n',
      ].join('\n'),
    );
  return 0;
}

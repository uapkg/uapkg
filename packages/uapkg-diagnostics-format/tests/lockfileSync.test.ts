import { createLockfileOutOfSyncDiagnostic } from '@uapkg/diagnostics';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { expect, it } from 'vite-plus/test';
import { createFormatterRegistry, defaultFormatters } from '../src/index.ts';
import { createInkRegistry, defaultInkComponents, DiagnosticView } from '../src/ink/index.ts';

it.each(['profile/logs/report.log', undefined])('shows the actual lockfile report status for %s', (logPath) => {
  const diagnostic = createLockfileOutOfSyncDiagnostic(
    [{ severity: 'error', code: 'LOCKFILE_PACKAGE_EXTRA', message: 'Unexpected package mesh.' }],
    1,
    logPath,
  );
  const text = createFormatterRegistry(defaultFormatters).format(diagnostic);
  const terminal = renderToString(
    createElement(DiagnosticView, { diagnostic, registry: createInkRegistry(defaultInkComponents) }),
    { columns: 160 },
  );
  for (const output of [text, terminal]) {
    expect(output).toContain('Unexpected package mesh.');
    expect(output).toContain(logPath ?? 'The full report could not be saved.');
    expect(output).not.toContain('undefined');
  }
});

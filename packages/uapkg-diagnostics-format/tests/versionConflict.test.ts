import { createVersionConflictDiagnostic } from '@uapkg/diagnostics';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { expect, it } from 'vite-plus/test';
import { createFormatterRegistry, defaultFormatters } from '../src/index.ts';
import { createInkRegistry, defaultInkComponents, DiagnosticView } from '../src/ink/index.ts';

it('shows the project and peer requirements in plain text and in the terminal', () => {
  const diagnostic = createVersionConflictDiagnostic('provider', ['1.0.0', '1.1.0'], 'default', [
    { consumer: 'play', range: '1.0.0' },
    { consumer: 'apivot@1.1.0', range: '1.1.0', peer: true },
  ]);
  const text = createFormatterRegistry(defaultFormatters).format(diagnostic);
  const terminal = renderToString(
    createElement(DiagnosticView, { diagnostic, registry: createInkRegistry(defaultInkComponents) }),
    { columns: 160 },
  );
  for (const output of [text, terminal]) {
    expect(output).toContain('play requires provider 1.0.0');
    expect(output).toContain('apivot@1.1.0 requires provider 1.1.0 as a peer dependency');
  }
});

import { stripVTControlCharacters } from 'node:util';
import { createRegistryUnreachableDiagnostic } from '@uapkg/diagnostics';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { expect, it } from 'vite-plus/test';
import { createFormatterRegistry, defaultFormatters } from '../src/index.ts';
import { createInkRegistry, defaultInkComponents, DiagnosticView } from '../src/ink/index.ts';

it.each([undefined, 403])('renders the Git exit code with HTTP status %s', (httpStatus) => {
  const diagnostic = createRegistryUnreachableDiagnostic({
    registryName: 'team',
    url: 'https://example.test/registry',
    cause: 'Git command failed: git clone.',
    initialized: false,
    gitExitCode: 128,
    httpStatus,
  });
  const text = createFormatterRegistry(defaultFormatters).format(diagnostic);
  const terminal = stripVTControlCharacters(
    renderToString(createElement(DiagnosticView, { diagnostic, registry: createInkRegistry(defaultInkComponents) })),
  );
  for (const output of [text, terminal]) {
    expect(output).toContain('Git exit code: 128');
    if (httpStatus === undefined) expect(output).not.toContain('HTTP');
    else expect(output).toMatch(/HTTP(?: status)?\s*:\s*403/);
  }
});

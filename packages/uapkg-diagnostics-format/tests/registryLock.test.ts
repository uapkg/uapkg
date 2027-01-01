import { stripVTControlCharacters } from 'node:util';
import { createLockAcquisitionFailedDiagnostic, type LockAcquisitionFailedDiagnostic } from '@uapkg/diagnostics';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { expect, it } from 'vite-plus/test';
import { createFormatterRegistry, defaultFormatters } from '../src/index.ts';
import { createInkRegistry, defaultInkComponents, DiagnosticView } from '../src/ink/index.ts';

function renderLockFailure(data: LockAcquisitionFailedDiagnostic['data']): string {
  const diagnostic = createLockAcquisitionFailedDiagnostic(data);
  const text = createFormatterRegistry(defaultFormatters).format(diagnostic);
  const terminal = stripVTControlCharacters(
    renderToString(createElement(DiagnosticView, { diagnostic, registry: createInkRegistry(defaultInkComponents) }), {
      columns: 400,
    }),
  );
  expect(text).toContain(diagnostic.message);
  expect(terminal).toContain(diagnostic.code);
  expect(terminal).toContain(diagnostic.message);
  expect(terminal.match(/Do not delete an active lock\./g)).toHaveLength(1);
  return terminal;
}

const lockPath = 'cache/mirror.lock';

it('shows the registry alias, actual wait and last observed owner in the terminal', () => {
  const output = renderLockFailure({
    lockPath,
    registryName: 'team',
    waitedMs: 60013,
    timeoutMs: 60000,
    ownerPid: 4321,
    heartbeatAgeMs: 0,
  });
  expect(output).toContain('Timed out after 60013 ms waiting for registry "team" at "cache/mirror.lock".');
  expect(output).toContain('Last observed owner PID 4321. Last heartbeat 0 ms ago.');
});

it('omits unavailable owner details when the lock record is incomplete', () => {
  const output = renderLockFailure({ lockPath, registryName: 'team', waitedMs: 60000, timeoutMs: 60000 });
  expect(output).toContain('waiting for registry "team"');
  expect(output).not.toMatch(/PID|heartbeat|undefined/);
});

it('distinguishes an immediate lock failure from a timeout', () => {
  const output = renderLockFailure({ lockPath, waitedMs: 0, timeoutMs: 0 });
  expect(output).toContain('Could not acquire the lock for the cache at "cache/mirror.lock".');
  expect(output).not.toMatch(/Timed out|PID|heartbeat/);
});

it.each(['total', 'no-progress'] as const)(
  'explains a %s timeout without exposing acquisition identifiers',
  (reason) => {
    const capped = reason === 'total';
    const output = renderLockFailure({
      lockPath,
      registryName: 'team',
      waitedMs: capped ? 120002 : 83101,
      timeoutMs: capped ? 120000 : 83100,
      ownerTimeoutMs: 60000,
      maxWaitMs: 120000,
      ownerChanges: capped ? 3 : 1,
      ownerObservedMs: capped ? 4321 : 60001,
      timeoutReason: reason,
      ownerPid: 42,
      heartbeatAgeMs: 200,
    });
    expect(output).toContain(capped ? 'Total wait limit reached' : 'No owner change within the wait limit');
    expect(output).toContain('Owner changes observed: ' + (capped ? 3 : 1));
    expect(output).toContain('Owner limit: 60000 ms. Total limit: 120000 ms.');
    expect(output).toContain('Last owner observed for ' + (capped ? 4321 : 60001) + ' ms.');
    expect(output).not.toMatch(/ownerId|undefined/);
  },
);

import { createRegistryUnreachableDiagnostic, type Diagnostic, TransactionFailure } from '@uapkg/diagnostics';
import { describe, expect, it } from 'vite-plus/test';
import { DiagnosticReporter } from '../../src/reporting/DiagnosticReporter.ts';
import { JsonReporter } from '../../src/reporting/JsonReporter.ts';
import { MemoryTextSink } from '../_fakes/MemoryTextSink.ts';

function unreachable(registryName = 'default', cause = 'offline') {
  return createRegistryUnreachableDiagnostic({
    registryName,
    url: 'https://example.test/registry',
    initialized: true,
    cause,
  });
}

describe('JsonReporter', () => {
  it('keeps a registry Git exit code distinct from an optional HTTP response', () => {
    const sink = new MemoryTextSink();
    const reporter = new JsonReporter(sink);
    const data = { ...unreachable().data, initialized: false, gitExitCode: 128 };
    const diagnostics = [
      createRegistryUnreachableDiagnostic(data),
      createRegistryUnreachableDiagnostic({ ...data, httpStatus: 403 }),
    ];
    reporter.emit({ status: 'error', command: 'install', diagnostics });
    const payload = JSON.parse(sink.lines[0]) as { diagnostics: Diagnostic[] };
    expect(payload.diagnostics.map((d) => d.data)).toEqual([data, { ...data, httpStatus: 403 }]);
  });

  it('emits a single JSON line per call', () => {
    const sink = new MemoryTextSink();
    const reporter = new JsonReporter(sink);
    reporter.emit({ status: 'ok', command: 'add', diagnostics: [], data: { added: 1 } });
    expect(sink.lines).toHaveLength(1);
    const parsed = JSON.parse(sink.lines[0]) as {
      status: string;
      command: string;
      data: { added: number };
      diagnostics: unknown[];
    };
    expect(parsed.status).toBe('ok');
    expect(parsed.command).toBe('add');
    expect(parsed.data.added).toBe(1);
    expect(parsed.diagnostics).toEqual([]);
  });

  it('always includes diagnostics array', () => {
    const sink = new MemoryTextSink();
    const reporter = new JsonReporter(sink);
    reporter.emit({ status: 'error', command: 'install', diagnostics: [] });
    const parsed = JSON.parse(sink.lines[0]) as { diagnostics: unknown[] };
    expect(Array.isArray(parsed.diagnostics)).toBe(true);
  });

  it('builds a success envelope with empty diagnostics by default', () => {
    const sink = new MemoryTextSink();
    const reporter = new JsonReporter(sink);

    reporter.emitSuccess('whoami', { field: 'username', value: 'octocat' });

    expect(JSON.parse(sink.lines[0])).toEqual({
      status: 'ok',
      command: 'whoami',
      data: { field: 'username', value: 'octocat' },
      diagnostics: [],
    });
  });

  it('builds an error envelope without data', () => {
    const sink = new MemoryTextSink();
    const reporter = new JsonReporter(sink);
    const diagnostic = {
      level: 'error' as const,
      code: 'CONTROL_PLANE_COMMAND_FAILED' as const,
      message: 'The account request failed.',
      data: { operation: 'whoami', serverCode: 'ACCOUNT_NOT_FOUND', status: 404 },
    };

    reporter.emitError('whoami', [diagnostic]);

    expect(JSON.parse(sink.lines[0])).toEqual({
      status: 'error',
      command: 'whoami',
      diagnostics: [diagnostic],
    });
  });

  it('reports a shared registry warning once per document without changing the installation result', () => {
    const sink = new MemoryTextSink();
    const reporter = new JsonReporter(sink);
    const diagnostics = Object.freeze(Array.from({ length: 147 }, () => unreachable()));
    const data = { plan: { unchanged: 147 } };
    const result = Object.freeze({ status: 'ok' as const, command: 'install', data, diagnostics });

    reporter.emit(result);
    reporter.emitSuccess('install', data, diagnostics);

    expect(sink.lines).toHaveLength(2);
    for (const line of sink.lines) {
      expect(JSON.parse(line)).toEqual({ ...result, diagnostics: [unreachable()] });
    }
    expect(diagnostics).toHaveLength(147);
  });

  it('distinguishes aliases, causes and severities while ignoring data key order', () => {
    const sink = new MemoryTextSink();
    const warning = unreachable();
    const alias = unreachable('studio');
    const otherCause = unreachable('default', 'permission denied');
    const error = { ...warning, level: 'error' as const };
    const { cause, ...rest } = warning.data;
    const reordered = { ...warning, data: { cause, ...rest }, emitFingerprint: ' ' };

    new JsonReporter(sink).emitError('install', [warning, alias, reordered, otherCause, error, alias, error]);

    expect(JSON.parse(sink.lines[0]).diagnostics).toEqual([warning, alias, otherCause, error]);
  });

  it('honors explicit fingerprints and only filters diagnostics marked once', () => {
    const sink = new MemoryTextSink();
    const first = { ...unreachable(), emitFingerprint: 'same' };
    const repeat = { ...first, message: 'Another description' };
    const other = { ...first, emitFingerprint: 'different' };
    const always = { ...first, emitPolicy: 'always' as const };
    const unmarked = { level: first.level, code: first.code, message: first.message, data: first.data };

    new JsonReporter(sink).emitSuccess('install', {}, [first, always, unmarked, repeat, other, always, unmarked]);

    expect(JSON.parse(sink.lines[0]).diagnostics).toEqual([first, always, unmarked, other, always, unmarked]);
  });

  it('keeps text history across reporters and isolates JSON in both directions', () => {
    const rendered: Diagnostic[] = [];
    const renderer = { render: (items: readonly Diagnostic[]) => rendered.push(...items) };
    const sink = new MemoryTextSink();
    const json = new JsonReporter(sink);
    const first = unreachable('text-first');
    const second = unreachable('json-first');

    new DiagnosticReporter(renderer).reportOne(first);
    json.emitSuccess('install', {}, [first, second, second]);
    new DiagnosticReporter(renderer).reportAll([first, second, second]);
    json.emitError('install', [first, second, first]);

    expect(rendered).toEqual([first, second]);
    expect(sink.lines.map((line) => JSON.parse(line).diagnostics)).toEqual([
      [first, second],
      [first, second],
    ]);
  });

  it('keeps the original installation failure and each restoration failure in order', () => {
    const sink = new MemoryTextSink();
    const failure = (phase: 'commit' | 'rollback', filePath: string) =>
      TransactionFailure.at(
        { participant: 'installation', phase, operation: 'rename', filePath, journalPath: 'journal' },
        new Error('file in use'),
      ).diagnostics;
    const failures = [...failure('commit', 'lock'), ...failure('rollback', 'one'), ...failure('rollback', 'two')];

    new JsonReporter(sink).emitError('install', [unreachable(), ...failures, unreachable()]);

    expect(JSON.parse(sink.lines[0])).toEqual({
      status: 'error',
      command: 'install',
      diagnostics: [unreachable(), ...failures],
    });
  });
});

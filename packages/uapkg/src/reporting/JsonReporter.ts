import type { Diagnostic } from '@uapkg/diagnostics';
import { recordDiagnosticCode } from '#cli/control-plane/InvocationClient.ts';
import { DiagnosticDeduplicator } from '#cli/reporting/DiagnosticDeduplicator.ts';
import { ProcessTextSink, type TextSink } from '#cli/reporting/TextSink.ts';

/**
 * Stable JSON envelope used when any command is invoked with `--json`.
 *
 * `status` is `ok` / `error` so scripts can branch on exit-independent
 * outcomes. `diagnostics` always appears (empty array when none), so
 * consumers never need to handle undefined.
 */
export interface JsonEnvelope<TData = unknown> {
  readonly status: 'ok' | 'error';
  readonly command: string;
  readonly data?: TData;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Writes a single JSON document to stdout per invocation. Never writes
 * progress or partial output — callers accumulate everything into a payload
 * and call `emit()` once at the end of a command.
 */
export class JsonReporter {
  public constructor(private readonly sink: TextSink = new ProcessTextSink(process.stdout)) {}

  public emitSuccess<TData>(command: string, data: TData, diagnostics: readonly Diagnostic[] = []): void {
    this.emit({ status: 'ok', command, data, diagnostics });
  }

  public emitError(command: string, diagnostics: readonly Diagnostic[]): void {
    this.emit({ status: 'error', command, diagnostics });
  }

  public emit<TData>(envelope: JsonEnvelope<TData>): void {
    recordDiagnosticCode(envelope.diagnostics);
    // Each document must be complete even when the reporter is reused.
    const diagnostics = new DiagnosticDeduplicator().filter(envelope.diagnostics);
    this.sink.writeLine(JSON.stringify({ ...envelope, diagnostics }, null, 2));
  }
}

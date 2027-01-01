import type { Diagnostic } from '@uapkg/diagnostics';
import { recordDiagnosticCode } from '#cli/control-plane/InvocationClient.ts';
import { DiagnosticDeduplicator } from '#cli/reporting/DiagnosticDeduplicator.ts';
import type { DiagnosticRenderer } from '#cli/reporting/DiagnosticRenderer.ts';
import { InkDiagnosticRenderer } from '#cli/reporting/InkDiagnosticRenderer.ts';
import { sortDiagnostics } from '#cli/reporting/TextSink.ts';

// All text reporters in one CLI process share the same output history.
const processDiagnostics = new DiagnosticDeduplicator();

/**
 * Human-readable diagnostic reporter.
 *
 * Routing policy: `error` → stderr, `warning` / `info` → stdout. Output
 * rendering is delegated to an injected {@link DiagnosticRenderer} so this
 * class is UI-agnostic.
 *
 * Defaults to the Ink renderer (styled, colored output); tests typically
 * inject {@link TextDiagnosticRenderer}.
 *
 * One instance is safe to reuse across commands in a single CLI run.
 */
export class DiagnosticReporter {
  public constructor(
    private readonly renderer: DiagnosticRenderer = new InkDiagnosticRenderer(),
    private readonly deduplicator: DiagnosticDeduplicator = processDiagnostics,
  ) {}

  public reportAll(diagnostics: readonly Diagnostic[]): void {
    recordDiagnosticCode(diagnostics);
    if (diagnostics.length === 0) return;
    const deduped = this.deduplicator.filter(diagnostics);
    if (deduped.length === 0) return;
    const sorted = sortDiagnostics(deduped);
    const errors = sorted.filter((d) => d.level === 'error');
    const others = sorted.filter((d) => d.level !== 'error');
    if (errors.length > 0) this.renderer.render(errors, 'stderr');
    if (others.length > 0) this.renderer.render(others, 'stdout');
  }

  public reportOne(diagnostic: Diagnostic): void {
    this.reportAll([diagnostic]);
  }
}

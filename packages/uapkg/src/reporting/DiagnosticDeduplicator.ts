import { createDiagnosticFingerprint, type Diagnostic } from '@uapkg/diagnostics';

/**
 * Keeps the first occurrence of each "once" diagnostic for this instance.
 */
export class DiagnosticDeduplicator {
  private readonly seen = new Set<string>();

  public filter(diagnostics: readonly Diagnostic[]): Diagnostic[] {
    const out: Diagnostic[] = [];
    for (const diagnostic of diagnostics) {
      if (diagnostic.emitPolicy !== 'once') {
        out.push(diagnostic);
        continue;
      }

      const fingerprint = this.fingerprintOf(diagnostic);
      if (this.seen.has(fingerprint)) {
        continue;
      }

      this.seen.add(fingerprint);
      out.push(diagnostic);
    }
    return out;
  }

  private fingerprintOf(diagnostic: Diagnostic): string {
    if (diagnostic.emitFingerprint && diagnostic.emitFingerprint.trim().length > 0) {
      return diagnostic.emitFingerprint;
    }

    return createDiagnosticFingerprint({
      level: diagnostic.level,
      code: diagnostic.code,
      message: diagnostic.message,
      hint: diagnostic.hint,
      data: diagnostic.data,
    });
  }
}

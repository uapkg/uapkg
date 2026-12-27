import type { CircularDepDiagnostic, Diagnostic } from '@uapkg/diagnostics';
import type { FormatterMap } from '#diagnostics-format/contracts/FormatterTypes.ts';
import { formatPlainText } from '#diagnostics-format/formatters/PlainTextFormatter.ts';

function formatCircularDep(d: Diagnostic): string {
  const data = (d as CircularDepDiagnostic).data;
  const lines = [`[ERROR CIRCULAR_DEP]: ${d.message}`, `  Cycle: ${data.path.join(' → ')}`];
  if (d.hint) lines.push(`  → ${d.hint}`);
  return lines.join('\n');
}

export const resolverFormatters: FormatterMap = {
  VERSION_CONFLICT: formatPlainText,
  CIRCULAR_DEP: formatCircularDep,
};

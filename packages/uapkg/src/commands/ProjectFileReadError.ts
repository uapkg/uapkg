import type { Diagnostic } from '@uapkg/diagnostics';

/** Keep field-level details when a project command reports a manifest or lockfile error. */
export function projectFileReadError(diagnostics: readonly Diagnostic[]): Error {
  const messages = diagnostics.map((diagnostic) => {
    if (diagnostic.code === 'LOCKFILE_MISSING') {
      return diagnostic.message + '\nRun "uapkg install" to create it.';
    }
    if (diagnostic.code === 'MANIFEST_INVALID' || diagnostic.code === 'LOCKFILE_INVALID') {
      return [diagnostic.message, ...diagnostic.data.issues].join('\n');
    }
    return diagnostic.message;
  });
  return new Error(messages.join('\n'));
}

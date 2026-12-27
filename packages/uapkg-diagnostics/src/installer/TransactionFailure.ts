import { createDiagnostic, type DiagnosticBase } from '#diagnostics/base/Diagnostic.ts';
import { createDiagnosticFingerprint } from '#diagnostics/base/DiagnosticFingerprint.ts';
import type { DiagnosticBag } from '#diagnostics/base/DiagnosticBag.ts';
import type { Diagnostic } from '#diagnostics/types.ts';

export interface TransactionOperation {
  participant: 'manifest' | 'shards' | 'installation';
  phase: 'publish' | 'commit' | 'rollback' | 'cleanup';
  operation: string;
  filePath: string;
  journalPath: string;
  sourcePath?: string;
}

export interface TransactionFailureData extends TransactionOperation {
  reason: string;
  fsCode?: string;
}

type TransactionCode =
  | 'INSTALL_COMMIT_FAILED'
  | 'MANIFEST_RECOVERY_FAILED'
  | 'SHARD_RECOVERY_FAILED'
  | 'INSTALL_RECOVERY_FAILED'
  | 'SHARD_INSTALL_FAILED'
  | 'INSTALL_CLEANUP_FAILED';

export type TransactionDiagnostic = {
  [Code in TransactionCode]: DiagnosticBase<Code, TransactionFailureData>;
}[TransactionCode];

function codeFor({ phase, participant }: TransactionOperation) {
  if (phase === 'commit') return 'INSTALL_COMMIT_FAILED';
  if (phase === 'cleanup') return 'INSTALL_CLEANUP_FAILED';
  if (phase === 'rollback') {
    if (participant === 'manifest') return 'MANIFEST_RECOVERY_FAILED';
    return participant === 'shards' ? 'SHARD_RECOVERY_FAILED' : 'INSTALL_RECOVERY_FAILED';
  }
  return participant === 'manifest' ? 'MANIFEST_WRITE_ERROR' : 'SHARD_INSTALL_FAILED';
}

/** Carry structured diagnostics through throwing transaction callbacks without reporting them twice. */
export class TransactionFailure extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: readonly Diagnostic[], cause?: unknown) {
    super(diagnostics.map((d) => d.message).join('\n'), { cause });
    this.diagnostics = diagnostics;
  }

  static at(context: TransactionOperation, cause: unknown): TransactionFailure {
    if (cause instanceof TransactionFailure) return cause;
    const failure = cause as (NodeJS.ErrnoException & { filePath?: string }) | undefined;
    const fsCode = failure?.code;
    const filePath = failure?.filePath ?? context.filePath;
    const reason = cause instanceof Error ? cause.message : String(cause);
    const data = { ...context, filePath, reason, ...(typeof fsCode === 'string' && { fsCode }) };
    const detail = fsCode && !reason.includes(fsCode) ? fsCode + ' ' + reason : reason;
    const message = 'Could not ' + context.operation + ' "' + filePath + '". ' + detail;
    return new TransactionFailure([createDiagnostic(codeFor(context), 'error', message, data) as Diagnostic], cause);
  }

  /** Keep the primary failure first, even when unwinding or inspecting the decision also fails. */
  static combine(first: TransactionFailure, next: TransactionFailure) {
    const seen = new Set(first.diagnostics.map(createDiagnosticFingerprint));
    const additional = next.diagnostics.filter((item) => !seen.has(createDiagnosticFingerprint(item)));
    return new TransactionFailure([...first.diagnostics, ...additional], new AggregateError([first, next]));
  }
}

export async function transactionStep<T>(context: TransactionOperation, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw TransactionFailure.at(context, cause);
  }
}

/** Only suppress a repeat of the same operation, paths and underlying error during a retry. */
export function reportRecoveryFailure(bag: DiagnosticBag, workspace: string, error: unknown, journalPath?: string) {
  let details = '';
  if (error instanceof TransactionFailure) {
    const seen = new Set(bag.all().map(createDiagnosticFingerprint));
    for (const item of error.diagnostics) {
      const key = createDiagnosticFingerprint(item);
      if (!seen.has(key)) bag.add(item);
      seen.add(key);
      if (!journalPath && item.data && typeof item.data === 'object' && 'journalPath' in item.data)
        journalPath = String(item.data.journalPath);
    }
  } else details = ' ' + (error instanceof Error ? error.message : String(error));
  bag.addError(
    'WORKSPACE_RECOVERY_FAILED',
    'Installation recovery is incomplete' + (journalPath ? ' at ' + journalPath : '') + '.' + details,
    { workspace, ...(journalPath && { journalPath }) },
    'Keep .uapkg/state/ intact. Resolve the reported errors and run "uapkg install" to finish recovery.',
  );
}

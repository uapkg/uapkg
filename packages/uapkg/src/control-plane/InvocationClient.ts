import { AsyncLocalStorage } from 'node:async_hooks';
import { clientHeaders } from '@uapkg/client';
import { isTelemetryEnabled } from '@uapkg/config';
import type { Diagnostic } from '@uapkg/diagnostics';
import type { Recorder } from '@uapkg/session';
import { UAPKG_CONTROL_PLANE_ENDPOINTS } from '#cli/control-plane/ControlPlaneEndpoints.ts';

const invocation = new AsyncLocalStorage<Recorder>();
export function withClientContext<T>(session: Recorder, operation: () => T): T {
  return invocation.run(session, operation);
}

export function addFirstPartyHeaders(url: URL, headers: Headers): void {
  const client = invocation.getStore()?.client;
  if (!client || url.origin !== UAPKG_CONTROL_PLANE_ENDPOINTS.apiBaseUrl || !isTelemetryEnabled()) return;
  for (const [name, value] of Object.entries(clientHeaders(client))) headers.set(name, value);
}

export function recordDiagnosticCode(diagnostics: readonly Diagnostic[]): void {
  const session = invocation.getStore();
  if (!session?.client) return;
  const first = diagnostics.find((item) => item.level === 'error');
  if (first) session.diagnostic(first.code);
}

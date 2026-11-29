import { requestsDebugInfo, runDebugInfo } from '#cli/cli/DebugInfo.ts';
import { parseUAPKGCommandLine } from '#cli/cli/parseCommandLine.ts';
import { launcherRetryInvocation } from '#cli/cli/launcherRetryInvocation.ts';
import type { Recorder } from '@uapkg/session';

export async function runUAPKGCLI(rawArgv = process.argv, session?: Recorder, dispatch?: (command?: string) => void) {
  // Consume launcher-only retry metadata before any package-authored child can inherit it.
  const retryFlags = process.env.UAPKG_LAUNCHER_EXECUTABLE ? process.env.UAPKG_INTERNAL_RETRY_FLAGS : undefined;
  delete process.env.UAPKG_INTERNAL_RETRY_FLAGS;
  if (rawArgv.slice(2).length === 1 && rawArgv[2] === '--internal-lifecycle-worker') {
    return (await import('@uapkg/lifecycle')).runLifecycleWorker();
  }
  if (requestsDebugInfo(rawArgv.slice(2))) {
    dispatch?.('debug-info');
    return await runDebugInfo();
  }
  const commandLine = await parseUAPKGCommandLine(rawArgv);
  const { UAPKGApplication } = await import('#cli/app/UAPKGApplication.ts');
  dispatch?.(commandLine.command);
  const app = new UAPKGApplication();
  const invocation = launcherRetryInvocation(rawArgv.slice(2), retryFlags);
  return session ? await app.run(commandLine, invocation, session) : await app.run(commandLine, invocation);
}

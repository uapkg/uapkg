import { isAbsolute, resolve } from 'node:path';
import { isSea } from 'node:sea';
import { resolveActiveUapkgProfileRoot } from '@uapkg/common';
import { isTelemetryEnabled } from '@uapkg/config';
import { createClientInvocation } from '@uapkg/client';
import { disabledRecorder, discardPending, runSessionSender, startSession, type Recorder } from '@uapkg/session';
import { UAPKG_BUILD_METADATA } from '#cli/build/BuildMetadata.ts';
import { UAPKG_CONTROL_PLANE_ENDPOINTS } from '#cli/control-plane/ControlPlaneEndpoints.ts';

const args = process.argv.slice(2);
const profileRoot = resolveActiveUapkgProfileRoot();
const isSender = args.length === 2 && args[0] === '--internal-session-sender';

if (isSender) {
  // A private child has no terminal streams and never invokes the user command.
  const cwd = process.env.UAPKG_INTERNAL_SESSION_CWD;
  if (cwd && isAbsolute(cwd)) {
    await runSessionSender(args[1]!, {
      profileRoot,
      cwd,
      apiOrigin: UAPKG_CONTROL_PLANE_ENDPOINTS.apiBaseUrl,
      enabled: isTelemetryEnabled,
    }).catch(() => {});
  }
} else {
  let session = disabledRecorder;
  const internal =
    (args.length === 1 && args[0] === '--internal-lifecycle-worker') ||
    process.env.UAPKG_INTERNAL_ENVINFO_COLLECTOR === '1';
  const disabling = !internal && disablingTelemetry(args);
  if (!internal) {
    try {
      if (isTelemetryEnabled() && !disabling) {
        const client = await createClientInvocation({
          cliVersion: UAPKG_BUILD_METADATA.packageVersion,
          launcherVersion: process.env.UAPKG_LAUNCHER_VERSION,
          distributionChannel: process.env.UAPKG_LAUNCHER_EXECUTABLE || isSea() ? 'native' : 'npm',
          command: initialCommand(args),
          profileRoot,
        });
        session = startSession(client, {
          profileRoot,
          executable: process.execPath,
          engineArgs: isSea() ? [] : [resolve(process.argv[1]!)],
          enabled: isTelemetryEnabled,
        });
      } else discardPending(profileRoot, isTelemetryEnabled);
    } catch {
      /* Telemetry setup cannot prevent the requested command from running. */
    }
  }
  await runForeground(session);
  // The normal config command now knows which project or global file it actually changed.
  if (disabling) discardPending(profileRoot, isTelemetryEnabled);
}

function initialCommand(argv: readonly string[]): string {
  if (argv.includes('--help') || argv.includes('-h')) return 'help';
  if (argv.includes('--version')) return 'version';
  if (argv.includes('--debug-info')) return 'debug-info';
  // Never retain a user-supplied token before command parsing has approved it.
  return 'unknown';
}

function disablingTelemetry(argv: readonly string[]): boolean {
  const words = argv.filter((arg) => !arg.startsWith('-'));
  return words[0] === 'config' && words[1] === 'set' && words[2] === 'telemetry' && words[3] === 'false';
}

async function runForeground(session: Recorder): Promise<void> {
  let dispatched = false;
  const dispatch = (command?: string) => {
    if (command) session.setCommand(command);
    if (!dispatched) {
      dispatched = true;
      session.timing('cli.startup', performance.now());
    }
  };
  const onExit = (code: number) => {
    dispatch();
    session.complete(code);
  };
  const onFatal = (error: Error) => session.crash(error);
  process.once('exit', onExit);
  process.on('uncaughtExceptionMonitor', onFatal);
  try {
    const { runForegroundCLI } = await import('#cli/cli/RunForeground.ts');
    process.exitCode = await runForegroundCLI(session, dispatch);
    dispatch();
  } catch (error) {
    session.crash(error);
    const { default: Log } = await import('@uapkg/log');
    Log.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

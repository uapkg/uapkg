import { isAbsolute, resolve } from 'node:path';
import { isSea } from 'node:sea';
import { resolveActiveUapkgProfileRoot } from '@uapkg/common';
import { isTelemetryEnabled } from '@uapkg/config';
import { createClientInvocation } from '@uapkg/client';
import {
  collectEngineAgent,
  createSessionCooldownCheck,
  disabledRecorder,
  discardPending,
  runSessionSender,
  startSession,
  type Recorder,
} from '@uapkg/session';
import { UAPKG_BUILD_METADATA } from '#cli/build/BuildMetadata.ts';
import { UAPKG_CONTROL_PLANE_ENDPOINTS } from '#cli/control-plane/ControlPlaneEndpoints.ts';

const args = process.argv.slice(2);
const profileRoot = resolveActiveUapkgProfileRoot();
const apiOrigin = UAPKG_CONTROL_PLANE_ENDPOINTS.apiBaseUrl;
const isSender = args.length === 2 && args[0] === '--internal-session-sender';
const engineArgs = isSea() ? [] : [resolve(process.argv[1]!)];

if (args.length === 1 && (args[0] === '--internal-debug-collector' || args[0] === '--internal-debug-worker')) {
  if (process.send && process.connected) {
    const { runEnvironmentCollector, runToolWorker } = await import('#cli/cli/DebugEnvironment.ts');
    if (args[0] === '--internal-debug-worker') await runToolWorker();
    else await runEnvironmentCollector();
  } else process.exitCode = 1;
} else if (args.length === 1 && args[0] === '--internal-engine-discovery') {
  const cwd = process.env.UAPKG_INTERNAL_SESSION_CWD;
  if (process.send && process.connected && cwd && isAbsolute(cwd)) {
    process.once('disconnect', () => process.exit(0));
    const { discoverProjectEngine, formatEngineAgent } = await import('@uapkg/engine-discovery');
    process.send(formatEngineAgent(await discoverProjectEngine(cwd)));
  }
} else if (isSender) {
  // A private child has no terminal streams and never invokes the user command.
  const cwd = process.env.UAPKG_INTERNAL_SESSION_CWD;
  if (cwd && isAbsolute(cwd)) {
    await runSessionSender(args[1]!, {
      profileRoot,
      cwd,
      apiOrigin,
      enabled: isTelemetryEnabled,
      collectEngineAgent: (signal) => collectEngineAgent(cwd, process.execPath, engineArgs, signal),
    }).catch(() => {});
  }
} else {
  let session = disabledRecorder;
  const internal = args.length === 1 && args[0] === '--internal-lifecycle-worker';
  const disabling = !internal && disablingTelemetry(args);
  // Local verification and generation must not start the background session sender.
  const command = args.find((arg, i) => !arg.startsWith('-') && args[i - 1] !== '--min-release-age');
  if (!internal && command !== 'vendor' && command !== 'sync') {
    try {
      const mayReport = createSessionCooldownCheck(profileRoot, apiOrigin);
      if (!isTelemetryEnabled() || disabling) {
        discardPending(profileRoot, isTelemetryEnabled);
      } else if (mayReport()) {
        const client = await createClientInvocation({
          cliVersion: UAPKG_BUILD_METADATA.packageVersion,
          launcherVersion: process.env.UAPKG_LAUNCHER_VERSION,
          distributionChannel: process.env.UAPKG_LAUNCHER_EXECUTABLE || isSea() ? 'native' : 'npm',
          command: initialCommand(args),
          profileRoot,
        });
        session = startSession(client, {
          profileRoot,
          apiOrigin,
          executable: process.execPath,
          engineArgs,
          enabled: (cwd, refresh) => isTelemetryEnabled(cwd) && mayReport(refresh),
        });
      }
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

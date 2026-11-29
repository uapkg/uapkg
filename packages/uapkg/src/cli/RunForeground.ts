import Config from '@uapkg/config';
import { configureLogger } from '@uapkg/log';
import type { Recorder } from '@uapkg/session';
import { registerLauncherNoticeFooter } from '#cli/cli/LauncherNotices.ts';
import { runUAPKGCLI } from '#cli/cli/runUAPKGCLI.ts';
import { withClientContext } from '#cli/control-plane/InvocationClient.ts';

export function runForegroundCLI(session: Recorder, dispatch: (command?: string) => void): Promise<number> {
  registerLauncherNoticeFooter();
  Config.reload({ cwd: process.cwd() });
  configureLogger({
    isVerboseEnabled: () => Config.get('term.verbose') === true,
    isQuietEnabled: () => Config.get('term.quiet') === true,
  });
  return withClientContext(session, () => runUAPKGCLI(process.argv, session, dispatch));
}

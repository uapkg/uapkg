import { randomUUID } from 'node:crypto';
import { release } from 'node:os';
import { resolveActiveUapkgProfileRoot } from '@uapkg/common';
import isCI from 'is-ci';
import { installationIdForProfile } from '#client/InstallationId.ts';

export interface ClientContext {
  command: string;
  readonly cliVersion: string;
  readonly launcherVersion?: string;
  readonly engineAgent?: string;
  readonly distributionChannel: 'npm' | 'native';
  readonly nodeVersion: string;
  readonly platform: string;
  readonly osVersion: string;
  readonly arch: string;
  readonly ci: boolean;
}

export interface ClientInvocation {
  readonly installationId: string;
  readonly sessionId: string;
  readonly context: ClientContext;
}

export async function createClientInvocation(options: {
  cliVersion: string;
  launcherVersion?: string;
  distributionChannel: 'npm' | 'native';
  command: string;
  profileRoot?: string;
}): Promise<ClientInvocation> {
  return {
    installationId: await installationIdForProfile(options.profileRoot ?? resolveActiveUapkgProfileRoot()),
    sessionId: randomUUID(),
    context: {
      command: options.command,
      cliVersion: options.cliVersion,
      ...(options.launcherVersion && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(options.launcherVersion)
        ? { launcherVersion: options.launcherVersion }
        : {}),
      distributionChannel: options.distributionChannel,
      nodeVersion: process.versions.node,
      platform: process.platform,
      osVersion: release(),
      arch: process.arch,
      ci: isCI,
    },
  };
}

/** Only for use by origin-checked first-party requests. No installation ID is included in these headers. */
export function clientHeaders(client: ClientInvocation): Record<string, string> {
  const { context } = client;
  return {
    'User-Agent': `uapkg/${context.cliVersion} (${context.platform}; ${context.arch})`,
    'UAPKG-Session': client.sessionId,
    'UAPKG-Command': context.command,
    'UAPKG-In-CI': String(context.ci),
    ...(context.launcherVersion ? { 'UAPKG-Launcher-Version': context.launcherVersion } : {}),
  };
}

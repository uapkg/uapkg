import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ObservedPluginLink } from '@uapkg/installer';

export function describePluginLink(link: ObservedPluginLink, path: string, name: string): string {
  switch (link.state) {
    case 'linked':
      return (
        `${path} points to "${link.actual}".` +
        (link.needsSync ? ' Run "uapkg sync" to refresh its managed inputs.' : '')
      );
    case 'redirected':
    case 'unconfigured':
      return `${path} points to "${link.actual}".`;
    case 'missing':
      return `${path} is missing.`;
    case 'dangling':
      return `${path} points to "${link.actual}", which is missing.`;
    case 'non-directory':
      return `${path} points to "${link.actual}", which is not a folder.`;
    case 'folder':
      if (link.packageName === name) return `${path} is a folder whose uapkg.json names "${name}".`;
      if (link.packageName) return `${path} contains a different plugin named "${link.packageName}".`;
      return `${path} contains an unrecognized folder.`;
    case 'file':
      return `A file occupies ${path}.`;
    case 'unreadable':
      return `Could not check ${path}. ${link.reason}`;
  }
}

export async function projectLinkStatus(
  workspace: string,
  name: string,
  path: string,
  local: string | undefined,
  link: ObservedPluginLink,
  patch: string | undefined,
): Promise<string> {
  const actual = describePluginLink(link, path, name);
  if (link.state === 'linked') return actual + (patch ? ' Its saved patch is suspended.' : '');
  if (link.state === 'unreadable') return actual;
  const configured = local ? `uapkg.json links ${name} to "${local}".` : `uapkg.json has no local link for ${name}.`;
  const folderExists =
    local &&
    (await stat(resolve(workspace, local)).then(
      (entry) => entry.isDirectory(),
      () => false,
    ));
  const relink = folderExists
    ? `Run "uapkg link ${name}" to use the configured folder.`
    : `Run "uapkg link ${name} <plugin-folder>" with the folder containing the plugin.`;
  const unlink = local
    ? `\nRun "uapkg unlink ${name}" to install the project dependency${patch ? ' with its saved patch' : ''}.`
    : '';
  return `${configured}\n${actual}\n${relink}${unlink}`;
}

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ResolvedConfig, LifecyclePolicyResolver } from '@uapkg/config';
import type { Diagnostic } from '@uapkg/diagnostics';
import {
  IntegrationDefinitionSchema,
  recoverWorkspaceIntegration,
  reconcileWorkspaceIntegration,
  type IntegrationDefinition,
} from '@uapkg/integration/runtime';
import type { InstallReport, VerifiedRelease } from '@uapkg/installer';
import { discoverEntries, type LifecycleEntries } from '#lifecycle/entries.ts';
import { getLifecycleWorkDir, runLifecycleOnce } from '#lifecycle/state.ts';
import { orderedReleases, releaseCapabilities } from '#lifecycle/schedule.ts';
import { runLifecycleEntry } from '#lifecycle/runner.ts';
import { ManifestSchema, type Manifest, type Capability } from '@uapkg/package-manifest-schema';

export interface RetryTarget {
  packageName: string;
  registry: string;
  capability: Capability;
}

export interface WorkspaceLifecycleOptions {
  workspaceRoot: string;
  report: Pick<
    InstallReport,
    | 'verifiedReleases'
    | 'failed'
    | 'skipped'
    | 'incompleteClosure'
    | 'transaction'
    | 'linkedPlugins'
    | 'localSources'
    | 'hostDependencies'
  >;
  manifest: Manifest;
  /** A member-scoped update refreshes those prepack pins instead of the project's own entry. */
  prepackMembers?: readonly { directory: string; manifest: Manifest }[];
  refresh: boolean;
  ignoreScripts: boolean;
  invocation: readonly string[];
  retry?: RetryTarget;
  config: ResolvedConfig;
  withVerifiedSnapshot<T>(release: VerifiedRelease, use: (source: string) => Promise<T>): Promise<T>;
  runtime: {
    pin(selector: string): Promise<string>;
    executable(selector: string): Promise<string>;
  };
}

export function formatRetryCommand(args: readonly string[]): string {
  const quote = (value: string) => {
    if (/^[A-Za-z0-9_@./:^=+-]+$/.test(value)) return value;
    const escaped = process.platform === 'win32' ? value.replaceAll("'", "''") : value.replaceAll("'", "'\\''");
    return "'" + escaped + "'";
  };
  return ['uapkg', ...args].map(quote).join(' ');
}

function failed(err: unknown, packageName?: string, capability?: string, registry?: string): Diagnostic {
  const retryCommand =
    packageName && registry && capability
      ? formatRetryCommand(['lifecycle', 'retry', packageName, '--registry', registry, '--capability', capability])
      : undefined;
  return {
    code: 'LIFECYCLE_FAILED',
    level: 'error',
    message: err instanceof Error ? err.message : String(err),
    hint:
      retryCommand ??
      (capability === 'integration'
        ? 'Resolve the error and run "uapkg install".'
        : 'Resolve the error and retry the command.'),
    data: { packageName, capability, retryCommand },
  };
}

export async function readReleaseEntries(source: string) {
  const manifest = ManifestSchema.parse(JSON.parse(await readFile(join(source, 'uapkg.json'), 'utf8')));
  return { entries: discoverEntries(source, manifest), selector: manifest.lifecycle?.runtime?.node };
}

interface DiscoveredRelease {
  release: VerifiedRelease;
  entries: LifecycleEntries;
  selector?: string;
  owner: string;
}

/** A failed graph must never enable direct plugins, including linked ones, or retire existing owners. */
export function isIncompleteInstall(report: WorkspaceLifecycleOptions['report']): boolean {
  return (
    report.transaction === 'rolled_back' ||
    report.failed.length > 0 ||
    report.skipped.length > 0 ||
    report.incompleteClosure.length > 0
  );
}

export async function runWorkspaceLifecycle(input: WorkspaceLifecycleOptions): Promise<Diagnostic[]> {
  const { manifest, report, retry, workspaceRoot, runtime } = input;
  if (isIncompleteInstall(report)) return [];
  const diagnostics: Diagnostic[] = [];
  const blocked = new Set<string>();
  let complete = !retry;
  const linked = report.linkedPlugins ?? [];
  const installedRoots = [
    ...(report.localSources ?? []),
    ...[...report.verifiedReleases, ...linked].map((release) => release.installedPath),
  ];
  // A previous activation can have left a descriptor and its ownership ledger mid-publication.
  // Finish that journal before a new hook can observe or modify the interrupted host state.
  if (manifest.kind !== 'shard') {
    try {
      recoverWorkspaceIntegration(workspaceRoot, installedRoots);
    } catch (error) {
      return [failed(error, undefined, 'integration')];
    }
  }
  const host = report.hostDependencies && new Set(report.hostDependencies);
  const isDirect = (name: string) =>
    Object.hasOwn(manifest.dependencies ?? {}, name) || Object.hasOwn(manifest.peerDependencies ?? {}, name);
  const directPlugins = linked
    .filter((link) => isDirect(link.packageName))
    .map((link) => ({ owner: 'dependency/' + link.registryId + '/' + link.packageName, pluginName: link.descriptor }));
  const integrations: { owner: string; definition: IntegrationDefinition }[] = [];
  const retainOwners = new Set<string>();
  const ready: DiscoveredRelease[] = [];
  const retryCommand = formatRetryCommand(input.invocation);
  if (input.refresh && !input.ignoreScripts) {
    const authors = input.prepackMembers ?? [{ directory: workspaceRoot, manifest }];
    for (const { directory, manifest: author } of authors) {
      const selector = author.lifecycle?.runtime?.node;
      if (!selector) continue;
      try {
        if (discoverEntries(directory, author, ['prepack']).prepack) await runtime.pin(selector);
      } catch (error) {
        diagnostics.push(failed(error, author.name, 'prepack'));
      }
    }
  }
  let retrySeen = false;

  const invoke = async (node: DiscoveredRelease, kind: Capability, source: string) => {
    if (!node.entries[kind]) return;
    const { release } = node;
    const matchesRetry =
      retry?.packageName === release.packageName && retry.registry === release.registry && retry.capability === kind;
    if (retry && !matchesRetry) {
      if (kind === 'integration') retainOwners.add(node.owner);
      return;
    }
    if (matchesRetry) retrySeen = true;
    const capabilities = releaseCapabilities(manifest.permissions?.releases, release);
    const allowed = capabilities
      ? capabilities.includes(kind)
      : !release.git && new LifecyclePolicyResolver().resolve(input.config, release.registry) === 'allow';
    if (input.ignoreScripts || !allowed) {
      if (kind === 'integration' && input.ignoreScripts) retainOwners.add(node.owner);
      if (!input.ignoreScripts) {
        const approveCommand = formatRetryCommand([
          'permissions',
          'approve',
          release.packageName,
          '--registry',
          release.registry,
          '--capability',
          kind,
        ]);
        diagnostics.push({
          code: 'LIFECYCLE_APPROVAL_REQUIRED',
          level: matchesRetry ? 'error' : 'info',
          message: `Installed ${release.packageName}@${release.version} from ${release.git ? release.git.url + (release.git.subdirectory ? '/' + release.git.subdirectory : '') + '#' + release.git.commit : release.registry}. Skipped unapproved ${kind}.`,
          hint: `${approveCommand}\nThen repeat: ${retryCommand}`,
          data: {
            packageName: release.packageName,
            registry: release.registry,
            version: release.version,
            capability: kind,
            approveCommand,
            retryCommand,
          },
        });
      }
      return;
    }
    // Resolve an intentionally refreshed pin even when the hook already has a successful receipt.
    if (input.refresh && node.selector) await runtime.pin(node.selector);
    const result = await runLifecycleOnce({ workspaceRoot, identity: release, kind, retry: matchesRetry }, async () => {
      const value = await runLifecycleEntry({
        kind,
        packageRoot: source,
        workspaceRoot,
        workDir: getLifecycleWorkDir(workspaceRoot, release),
        entry: node.entries[kind]!,
        nodeExecutable: node.selector ? await runtime.executable(node.selector) : undefined,
      });
      return kind === 'integration' ? IntegrationDefinitionSchema.parse(value) : null;
    });
    if (kind === 'integration')
      integrations.push({ owner: node.owner, definition: IntegrationDefinitionSchema.parse(result.value) });
  };

  for (const release of orderedReleases(report.verifiedReleases)) {
    let capability: Capability | undefined;
    try {
      await input.withVerifiedSnapshot(release, async (source) => {
        const owner = `${release.registryId}/${release.packageName}`;
        if (isDirect(release.packageName)) {
          const descriptors = (await readdir(source, { withFileTypes: true })).filter(
            (f) => f.isFile() && f.name.toLowerCase().endsWith('.uplugin'),
          );
          if (descriptors.length !== 1)
            throw new Error(`${release.packageName} must contain exactly one root .uplugin descriptor.`);
          directPlugins.push({ owner: 'dependency/' + owner, pluginName: descriptors[0]!.name.slice(0, -8) });
        }
        if (blocked.has(release.packageName) || release.dependencies.some((name) => blocked.has(name))) {
          blocked.add(release.packageName);
          return;
        }
        if (release.git?.plain) return;
        const node = { release, owner: 'integration/' + owner, ...(await readReleaseEntries(source)) };
        capability = 'postinstall';
        await invoke(node, 'postinstall', source);
        if (manifest.kind === 'project' && (!host || host.has(release.packageName))) ready.push(node);
      });
    } catch (e) {
      complete = false;
      blocked.add(release.packageName);
      diagnostics.push(failed(e, release.packageName, capability, release.registry));
    }
  }
  for (const node of ready) {
    if (node.release.dependencies.some((name) => blocked.has(name))) {
      blocked.add(node.release.packageName);
      continue;
    }
    if (!node.entries.integration) continue;
    try {
      await input.withVerifiedSnapshot(node.release, (source) => invoke(node, 'integration', source));
    } catch (e) {
      complete = false;
      blocked.add(node.release.packageName);
      diagnostics.push(failed(e, node.release.packageName, 'integration', node.release.registry));
    }
  }
  if (retry && !retrySeen)
    diagnostics.push(
      failed(
        new Error(`No eligible installed ${retry.capability} entry for ${retry.packageName} from ${retry.registry}.`),
      ),
    );
  try {
    if (manifest.kind === 'shard') return diagnostics;
    await reconcileWorkspaceIntegration({
      workspaceRoot,
      workspaceKind: manifest.kind,
      directPlugins,
      installedRoots,
      integrations,
      complete,
      retainOwners: [...retainOwners],
    });
  } catch (e) {
    diagnostics.push(failed(e, undefined, 'integration'));
  }
  return diagnostics;
}

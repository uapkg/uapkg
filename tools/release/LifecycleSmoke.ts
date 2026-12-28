import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { smokeDependencyGraph, smokeWhy } from './DependencyGraphSmoke.ts';
import { smokeInstallationSafety } from './InstallationSafetySmoke.ts';
import { managedRuntimeSmokeMajor, smokeManagedRuntime } from './ManagedLifecycleSmoke.ts';

interface Output {
  pid: number;
  stdout: string;
}
interface Envelope {
  status: string;
  diagnostics: {
    code: string;
    data?: {
      packageName?: string;
      capability?: string;
      registry?: string;
      approveCommand?: string;
      retryCommand?: string;
    };
  }[];
}
interface RecordFile {
  name: string;
  kind?: 'plugin' | 'shard';
  packageSource: { type: 'git'; url: string };
  versions: Record<string, unknown>;
}
const version = '1.0.0';
const leaf = 'smoke-leaf';
const parent = 'smoke-parent';
const silent = 'smoke-silent';
const leafPlugin = 'FixtureLeaf';
const parentPlugin = 'FixtureParent';
const silentPlugin = 'FixtureSilent';

// A single response write can mask Node SEA failures that only occur when
// several network chunks queue up while the destination file is busy.
async function* fragments(body: Buffer) {
  const size = 4096;
  for (let offset = 0; offset < body.length; offset += size) {
    if (offset < 8 * size) await delay(1);
    yield body.subarray(offset, offset + size);
  }
}

async function write(file: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
}
function json(file: string, value: unknown) {
  return write(file, JSON.stringify(value, null, 2));
}
async function readJson(file: string) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
function denied(result: Output) {
  const envelope: Envelope = JSON.parse(result.stdout);
  assert.equal(envelope.status, 'ok', result.stdout);
  return envelope.diagnostics.filter((d) => d.code === 'LIFECYCLE_APPROVAL_REQUIRED').map((d) => d.data!);
}
function pluginNames(doc: { Plugins?: { Name: string; Enabled: boolean }[] }) {
  return (doc.Plugins ?? [])
    .filter((p) => p.Enabled)
    .map((p) => p.Name)
    .sort();
}

/** Exercise the shipped CLI, including its packaged child worker and release-verification boundary. */
export async function smokeLifecycle(executable: string, engineArgs: readonly string[]): Promise<void> {
  const engine = /[/\\]/.test(executable) ? path.resolve(executable) : executable;
  const prefix = await Promise.all(
    engineArgs.map(async (arg) => {
      if (arg.startsWith('-')) return arg;
      return (await fs.stat(arg).catch(() => undefined))?.isFile() ? path.resolve(arg) : arg;
    }),
  );
  // macOS can spell the temporary directory differently from process.cwd() and process.execPath.
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'uapkg-release-lifecycle-')));
  const home = path.join(temp, 'home');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    UAPKG_NO_TELEMETRY: '1',
    HOME: home,
    USERPROFILE: home,
    UAPKG_INTERNAL_CONFIG_CACHE_HOME: path.join(home, '.uapkg'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    NO_COLOR: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const artifacts = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const body = artifacts.get(req.url ?? '');
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': body.length });
    if (body.length > 64 * 1024) Readable.from(fragments(body)).pipe(res);
    else res.end(body);
  });
  function run(cwd: string, ...args: string[]): Promise<Output> {
    return runWithEnvironment(cwd, env, args);
  }
  function runWithEnvironment(
    cwd: string,
    environment: NodeJS.ProcessEnv,
    args: readonly string[],
    expectedExit = 0,
    timeout = 60_000,
  ): Promise<Output> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        engine,
        [...prefix, ...args],
        { cwd, env: environment, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if ((error ? error.code : 0) !== expectedExit)
            reject(
              new Error(
                `Packaged CLI ${args.join(' ')} expected exit ${expectedExit} in ${path.basename(cwd)}:\n${stdout}\n${stderr}\n${error?.message ?? 'Exited successfully'}`,
              ),
            );
          else resolve({ pid: child.pid!, stdout });
        },
      );
    });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const primary = origin + '/registry-a';
    const secondary = origin + '/registry-b';
    const ref = { type: 'branch', value: 'main' };
    const config = (url: string) => ({
      registry: 'default',
      registries: { default: { url, ref, ttlSeconds: 86400 }, secondary: { url: secondary, ref, ttlSeconds: 86400 } },
      network: { retries: 0 },
    });
    // Both public distribution modes select their own profile suffix at startup.
    const profiles = [path.join(home, '.uapkg'), path.join(home, '.uapkg-development')];
    async function seed(url: string, records: RecordFile[]) {
      // The cache key is the SHA-256 of the sorted identity fields.
      const registryIdentifier = sha256(JSON.stringify({ ref, url }));
      const caches = profiles.map((profile) => path.join(profile, 'registry', registryIdentifier.slice(0, 16)));
      for (const cache of caches) {
        await json(path.join(cache, 'registry.json'), {
          registryIdentifier,
          lastRegistrySyncAt: Math.floor(Date.now() / 1000),
        });
        await json(path.join(cache, 'registry', '.uapkg', 'registry.meta.json'), {
          schemaVersion: 1,
          registry: { id: '00000000-0000-4000-a000-000000000020', name: 'Loopback registry', registryType: 'private' },
        });
        for (const record of records)
          await json(path.join(cache, 'registry', 'packages', record.name[0], record.name + '.json'), record);
      }
      return caches;
    }
    async function pack(
      name: string,
      dependencies: Record<string, unknown> = {},
      release = version,
    ): Promise<RecordFile> {
      const dir = path.join(temp, 'authors', name);
      const out = path.join(temp, name + '-' + release + '.tgz');
      const packed = await run(dir, 'pack', '--outFile', out);
      if (name === leaf) {
        const generated = await readJson(path.join(dir, 'generated-by-prepack.json'));
        assert.equal(generated.value, 'from the sibling module');
        assert.notEqual(generated.pid, packed.pid);
      }
      const bytes = await fs.readFile(out);
      const resource = '/assets/' + path.basename(out);
      artifacts.set(resource, bytes);
      return {
        name,
        packageSource: { type: 'git', url: primary },
        versions: {
          [release]: {
            meta: { publishedAt: 1700000000 },
            gitTree: 'a'.repeat(40),
            private: false,
            dependencies,
            releaseFiles: {
              package: { url: origin + resource, integrity: { hash: 'sha256:' + sha256(bytes), size: bytes.length } },
            },
          },
        },
      };
    }
    async function author(name: string, plugin: string, extra: Record<string, unknown> = {}) {
      const dir = path.join(temp, 'authors', name);
      await json(path.join(dir, 'uapkg.json'), { kind: 'plugin', name, version, ...extra });
      await json(path.join(dir, plugin + '.uplugin'), { FileVersion: 3 });
      await json(path.join(dir, '.uapkg', 'config.json'), config(primary));
      return dir;
    }
    // Exercise diagnostics through the same JSON boundary used by CI clients.
    const check = path.join(temp, 'diagnostics');
    await json(path.join(check, 'Check.uproject'), { FileVersion: 3 });
    await json(path.join(check, '.uapkg/config.json'), config(primary));
    await author('tools', 'Tools');
    await author('client', 'Client', { peerDependencies: { tools: '^2.0.0' } });
    const tools = 'local:../authors/tools';
    async function rejectInstall(fields: Record<string, unknown>, code: string) {
      await json(path.join(check, 'uapkg.json'), { kind: 'project', name: 'check', version, ...fields });
      const result = await runWithEnvironment(check, env, ['install', '--json'], 1);
      const { diagnostics }: Envelope = JSON.parse(result.stdout);
      assert.deepEqual(
        diagnostics.map((d) => d.code),
        [code],
        result.stdout,
      );
      assert.equal(diagnostics[0]!.data?.packageName, 'tools');
      await assert.rejects(fs.access(path.join(check, 'uapkg.lock')), { code: 'ENOENT' });
    }
    await rejectInstall({ dependencies: { tools, client: 'local:../authors/client' } }, 'LOCAL_VERSION_CONFLICT');
    await rejectInstall({ vendor: true, dependencies: { tools } }, 'VENDOR_SOURCE_INVALID');

    const inherited = { tools: { version, registry: 'default' } };
    await author('adapter', 'Adapter', { dependencies: inherited });
    const toolsRecord = await pack('tools');
    await seed(secondary, [toolsRecord, await pack('adapter', inherited)]);
    const runJson = async (dir: string, args: string[], expectedExit = 0, timeout?: number) => {
      const { stdout } = await runWithEnvironment(dir, env, [...args, '--json'], expectedExit, timeout);
      const response: Envelope = JSON.parse(stdout);
      assert.equal(response.status, expectedExit ? 'error' : 'ok', stdout);
      return stdout;
    };
    await smokeDependencyGraph(temp, config(primary), env, runJson);
    const safety = origin + '/safety';
    await author('tools', 'Tools', { version: '1.1.0' });
    const newer = await pack('tools', {}, '1.1.0');
    const runtime = path.join(temp, 'authors', 'counter');
    await json(path.join(runtime, 'uapkg.json'), { kind: 'shard', shardType: 'runtime', name: 'counter', version });
    await write(path.join(runtime, 'include/shard.h'), '#pragma once\nnamespace UAPKG_RUNTIME {}\n');
    await write(path.join(runtime, 'src/Counter.cpp'), 'namespace UAPKG_RUNTIME { int Count = 0; }\n');
    const caches = await seed(safety, [
      { ...toolsRecord, versions: { ...toolsRecord.versions, ...newer.versions } },
      { ...(await pack('counter')), kind: 'shard' },
    ]);
    await smokeInstallationSafety(temp, config(safety), caches, runJson);
    // Pack and download both kinds of archive with an empty cache.
    const shard = 'smoke-shard';
    const shardDir = path.join(temp, 'authors', shard);
    await json(path.join(shardDir, 'uapkg.json'), { kind: 'shard', shardType: 'embedded', name: shard, version });
    await write(path.join(shardDir, 'include/shard.h'), '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
    const shardPayload = randomBytes(384 * 1024);
    await fs.writeFile(path.join(shardDir, 'payload.bin'), shardPayload);
    const shardRecord = { ...(await pack(shard)), kind: 'shard' as const };
    const leafDir = await author(leaf, leafPlugin, { integration: { entry: '.uapkg/host.ts' } });
    const pluginPayload = randomBytes(384 * 1024);
    await fs.writeFile(path.join(leafDir, 'payload.bin'), pluginPayload);
    await write(
      path.join(leafDir, '.uapkg', 'value.mjs'),
      "export const value = 'from the sibling module';\nexport const hostPlugin = 'HostCapability';\n",
    );
    await write(
      path.join(leafDir, '.uapkg', 'lifecycle', 'prepack.ts'),
      [
        "import fs from 'node:fs'; import path from 'node:path'; import {value} from '../value.mjs';",
        "export default ({packageRoot}: {packageRoot:string}) => fs.writeFileSync(path.join(packageRoot,'generated-by-prepack.json'), JSON.stringify({value,pid:process.pid}));",
      ].join('\n'),
    );
    await write(
      path.join(leafDir, '.uapkg', 'lifecycle', 'postinstall.ts'),
      [
        "import fs from 'node:fs'; import path from 'node:path'; import {value} from '../value.mjs';",
        'export default ({workspaceRoot,workDir}: {workspaceRoot:string;workDir:string}) => {',
        "if (path.resolve(process.cwd()) !== path.resolve(workDir)) throw new Error('Unexpected hook work directory');",
        "fs.appendFileSync(path.join(workspaceRoot,'hook-runs.jsonl'),JSON.stringify({value,pid:process.pid})+'\\n'); };",
      ].join('\n'),
    );
    await write(
      path.join(leafDir, '.uapkg', 'host.ts'),
      [
        "import {defineIntegration} from '@uapkg/integration'; import {hostPlugin} from './value.mjs';",
        'const name:string=hostPlugin; export default defineIntegration({setupProject:{plugins:[name]},',
        'setupTargets:[{select:["GameEOS"], includes:"using System.Collections.Generic;",',
        'constructorBody:\'GlobalDefinitions.Add("SMOKE_EOS=1");\'}]});',
      ].join('\n'),
    );
    const records = [await pack(leaf), shardRecord];
    await seed(primary, records);
    const silentDeps = { [leaf]: version };
    const silentDir = await author(silent, silentPlugin, { dependencies: silentDeps });
    await run(silentDir, 'install', '--ignore-scripts', '--json');
    records.push(await pack(silent, silentDeps));
    await seed(primary, records);
    const deps = { [leaf]: version, [silent]: version };
    const parentDir = await author(parent, parentPlugin, { dependencies: deps });
    await write(
      path.join(parentDir, '.uapkg', 'lifecycle', 'postinstall.mjs'),
      "export default () => { throw new Error('Unapproved parent hook ran'); };",
    );
    await run(parentDir, 'install', '--ignore-scripts', '--json');
    assert.deepEqual(pluginNames(await readJson(path.join(parentDir, parentPlugin + '.uplugin'))), [
      leafPlugin,
      silentPlugin,
    ]);
    records.push(await pack(parent, deps));
    await seed(primary, records);
    await seed(secondary, records);
    await smokeWhy(
      temp,
      config(primary),
      shard,
      async (dir, args, exit) => (await runWithEnvironment(dir, env, args, exit)).stdout,
    );
    const project = path.join(temp, 'game');
    const manifest = path.join(project, 'uapkg.json');
    const descriptor = path.join(project, 'Game.uproject');
    const runs = path.join(project, 'hook-runs.jsonl');
    const localConfig = path.join(project, '.uapkg', 'config.json');
    await json(manifest, { name: 'smoke-game', kind: 'project', version, dependencies: { [shard]: version } });
    await json(descriptor, { FileVersion: 3 });
    await write(
      path.join(project, 'Source/Game.Target.cs'),
      'using UnrealBuildTool;\npublic class GameTarget : TargetRules { public GameTarget(TargetInfo t) : base(t) {} }\n',
    );
    const derivedTarget = path.join(project, 'Source/GameEOS.Target.cs');
    await write(
      derivedTarget,
      [
        'global using System;',
        'using UnrealBuildTool;',
        'public class GameEOSTarget : GameTarget {',
        '#if false',
        '  public GameEOSTarget(TargetInfo ignored) : base(ignored) {}',
        '#endif',
        '  public GameEOSTarget(TargetInfo t) : base(t) {}',
        '}',
        '',
      ].join('\n'),
    );
    await json(localConfig, config(primary));
    const add = ['add', parent + '@' + version, '--json'];
    const blocked = denied(await run(project, ...add));
    assert.deepEqual(blocked.map((d) => [d.packageName, d.capability].join('/')).sort(), [
      leaf + '/integration',
      leaf + '/postinstall',
      parent + '/postinstall',
    ]);
    assert.deepEqual(pluginNames(await readJson(descriptor)), [parentPlugin]);
    assert.equal(await fs.readFile(runs, 'utf8').catch(() => ''), '');
    const managed = path.join(project, 'Plugins', 'uapkg');
    assert.equal((await readJson(path.join(managed, parent, 'uapkg.json'))).name, parent);
    const installed = path.join(managed, leaf);
    assert.deepEqual(await fs.readFile(path.join(installed, 'payload.bin')), pluginPayload);
    const shardBase = path.join(managed, '.shards', shard);
    const instances = await fs.readdir(shardBase);
    assert.equal(instances.length, 1);
    assert.deepEqual(await fs.readFile(path.join(shardBase, instances[0]!, 'payload.bin')), shardPayload);
    assert.equal((await readJson(path.join(installed, 'generated-by-prepack.json'))).value, 'from the sibling module');
    await assert.rejects(fs.access(path.join(managed, parent, 'Plugins', 'uapkg', leaf)));
    const installedEntry = path.join(installed, '.uapkg', 'lifecycle', 'postinstall.ts');
    const tampered = "throw new Error('Executed the edited installed file instead of the verified release');";
    await write(installedEntry, tampered);
    const approve = async (capability: string) => {
      const diagnostic = blocked.find((d) => d.packageName === leaf && d.capability === capability)!;
      assert.equal(
        diagnostic.approveCommand,
        `uapkg permissions approve ${leaf} --registry default --capability ${capability}`,
      );
      assert.equal(diagnostic.retryCommand, 'uapkg ' + add.join(' '));
      if (capability === 'postinstall') await run(project, ...diagnostic.approveCommand!.split(' ').slice(1));
      else await run(project, 'permissions', 'approve', leaf, '--capability', capability);
    };
    await approve('postinstall');
    const retry = await run(project, ...add);
    assert.deepEqual(
      denied(retry)
        .map((d) => d.capability + '/' + d.packageName)
        .sort(),
      ['integration/' + leaf, 'postinstall/' + parent],
    );
    const once = await fs.readFile(runs, 'utf8');
    const result = JSON.parse(once.trim());
    assert.equal(result.value, 'from the sibling module');
    assert.notEqual(result.pid, retry.pid);
    assert.equal(await fs.readFile(installedEntry, 'utf8'), tampered);
    await approve('integration');
    const frozen = ['install', '--frozen', '--json'];
    assert.deepEqual(
      denied(await run(project, ...frozen)).map((d) => d.packageName),
      [parent],
    );
    assert.deepEqual(pluginNames(await readJson(descriptor)), [parentPlugin, 'HostCapability'].sort());
    const editedTarget = await fs.readFile(derivedTarget, 'utf8');
    assert.match(editedTarget, /global using System;[\s\S]*using System\.Collections\.Generic;/);
    assert.match(editedTarget, /#endif[\s\S]*UAPKG-BEGIN integration:constructorBody\s+\{\s+GlobalDefinitions\.Add/);
    await run(project, ...frozen);
    assert.equal(await fs.readFile(derivedTarget, 'utf8'), editedTarget);
    assert.equal(await fs.readFile(runs, 'utf8'), once);
    const grants = (await readJson(manifest)).permissions;
    assert.deepEqual(
      grants.releases.map((r: { capabilities: string[] }) => r.capabilities),
      [['integration', 'postinstall']],
    );
    // The tag and tarball bytes are identical on both registry identities. Neither the alias nor a previous grant can authorize the other origin.
    await json(localConfig, config(secondary));
    assert.deepEqual(
      denied(await run(project, ...frozen))
        .map((d) => d.packageName + '/' + d.capability)
        .sort(),
      blocked.map((d) => d.packageName + '/' + d.capability).sort(),
    );
    assert.deepEqual((await readJson(manifest)).permissions, grants);
    const historical = grants.releases[0];
    const listed = (await run(project, 'permissions', 'list')).stdout;
    for (const identityField of [leaf + '@' + version, historical.registryId, historical.integrity]) {
      assert(listed.includes(identityField), 'permissions list must identify the saved grant: ' + identityField);
    }
    await run(
      project,
      'permissions',
      'revoke',
      leaf,
      '--capability',
      'postinstall',
      '--integrity',
      historical.integrity,
      '--registry-id',
      historical.registryId,
    );
    assert.deepEqual((await readJson(manifest)).permissions.releases, [
      { ...historical, capabilities: ['integration'] },
    ]);
    assert.equal(await fs.readFile(runs, 'utf8'), once);
    const other = path.join(temp, 'other');
    await json(path.join(other, 'uapkg.json'), {
      name: 'other-project',
      kind: 'project',
      version,
      permissions: grants,
    });
    await json(path.join(other, 'Other.uproject'), { FileVersion: 3 });
    await json(path.join(other, '.uapkg/config.json'), config(primary));
    assert.deepEqual(
      denied(await run(other, 'add', leaf + '@' + version, '--registry', 'secondary', '--json'))
        .map((d) => [d.registry, d.capability].join('/'))
        .sort(),
      ['secondary/integration', 'secondary/postinstall'],
    );
    assert.deepEqual((await readJson(path.join(other, 'uapkg.json'))).permissions, grants);
    const capability = ['--capability', 'postinstall'];
    for (const [command, action] of [
      ['permissions', 'approve'],
      ['permissions', 'revoke'],
      ['lifecycle', 'retry'],
    ] as const) {
      await assert.rejects(run(other, command, action, leaf, ...capability), (error: Error) => {
        assert.match(error.message, /PACKAGE_REGISTRY_AMBIGUOUS/);
        assert.match(error.message, /--registry default/);
        assert.match(error.message, /--registry secondary/);
        return true;
      });
    }
    assert.deepEqual((await readJson(path.join(other, 'uapkg.json'))).permissions, grants);
    const otherRuns = path.join(other, 'hook-runs.jsonl');
    await assert.rejects(fs.access(otherRuns), { code: 'ENOENT' });
    await run(other, 'permissions', 'approve', leaf, '--registry', 'secondary', ...capability);
    await run(other, 'install', '--frozen');
    assert.equal(JSON.parse((await fs.readFile(otherRuns, 'utf8')).trim()).value, 'from the sibling module');
    const managedCache = process.env.UAPKG_RELEASE_SMOKE_NODE_CACHE;
    if (managedCache) {
      const major = managedRuntimeSmokeMajor;
      const name = 'smoke-managed-runtime';
      const authored = await author(name, 'ManagedRuntime', { lifecycle: { runtime: { node: major } } });
      await write(
        path.join(authored, '.uapkg/lifecycle/postinstall.mjs'),
        [
          "import fs from 'node:fs'; import path from 'node:path';",
          "export default ({workspaceRoot}) => fs.appendFileSync(path.join(workspaceRoot,'managed-worker.jsonl'),",
          " JSON.stringify({executable:process.execPath,version:process.version})+'\\n');",
        ].join('\n'),
      );
      await seed(primary, [await pack(name)]);
      const managedProject = path.join(temp, 'managed-game');
      await json(path.join(managedProject, 'uapkg.json'), { kind: 'project', name: 'managed-game', version });
      await json(path.join(managedProject, 'ManagedGame.uproject'), { FileVersion: 3 });
      await json(path.join(managedProject, '.uapkg/config.json'), config(primary));
      await smokeManagedRuntime({
        cache: path.resolve(managedCache),
        profiles,
        project: managedProject,
        name,
        major,
        run: (...args) => runWithEnvironment(managedProject, { ...env, UAPKG_OFFLINE: '1' }, args),
      });
    }
    process.stdout.write(
      'Packaged lifecycle smoke passed: prepack, verified postinstall retry, SDK integration, native references, exact registry grants and unchanged installs.\n',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [engine, ...args] = process.argv.slice(2);
  if (!engine) throw new Error('Usage: node tools/release/LifecycleSmoke.ts <engineExecutable> [...engineArgs]');
  await smokeLifecycle(engine, args);
}

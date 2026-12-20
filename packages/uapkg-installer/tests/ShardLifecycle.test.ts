import { mkdtemp, readFile, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import {
  renderVendorShardBindings,
  verifyVendorShardBindings,
  writeShardBindings,
} from '../src/shards/ShardBindings.ts';
import { runtimeInclude, runtimeName, token } from '../src/shards/ShardCpp.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

const workspaces: string[] = [];
const rules = 'Plugins/uapkg/UapkgShardRules';
const bindings = '.uapkg/bindings/shards';

function expectInOrder(source: string, steps: string[]) {
  let pos = -1;
  for (const step of steps) {
    pos = source.indexOf(step, pos + 1);
    expect(pos, step).toBeGreaterThan(-1);
  }
}

async function fixture() {
  const workspace = await mkdtemp(join(tmpdir(), 'uapkg-lifecycle-'));
  workspaces.push(workspace);
  const { nodes, consumers } = await shardProbe(workspace);
  for (const id of ['v1', 'v2']) {
    nodes[id].shardType = 'runtime';
    await put(join(nodes[id].directory, 'include/shard.h'), '#pragma once\nnamespace UAPKG_RUNTIME {}\n');
  }
  const render = () => renderVendorShardBindings(workspace, consumers, nodes);
  const install = () => writeShardBindings(workspace, consumers, nodes, false, undefined, 'vendor');
  const verify = () => verifyVendorShardBindings(workspace, consumers, nodes);
  const read = (file: string) => readFile(join(workspace, rules, file), 'utf8');
  const hook = (id: string) => join(nodes[id].directory, 'src/lifecycle.cpp');
  return { workspace, nodes, consumers, render, install, verify, hook, read };
}

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('keeps embedded-only projects free of runtime startup code', async () => {
  const { workspace } = await fixture();
  const { consumers, nodes } = await shardProbe(workspace);
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  const descriptor = JSON.parse(files[rules + '/UapkgShardRules.uplugin']);
  expect(descriptor.EnabledByDefault).toBe(false);
  expect(descriptor.Modules).toBeUndefined();
  expect(files[rules + '/Source/Private/UapkgShardRules.cpp']).toBeUndefined();
  expect(files[rules + '/Source/UapkgShardRules.Build.cs']).not.toContain('ConfigureLifecycle');
  expect(files[bindings + '/lifecycle/uapkg/lifecycle.hpp']).not.toContain('LoadModuleChecked');
});

it('loads ordinary runtimes through Unreal without the optional callback infrastructure', async () => {
  const { render } = await fixture();
  const files = await render();
  const bootstrap = files[rules + '/Source/Private/UapkgShardRules.cpp'];
  const build = files[rules + '/Source/UapkgShardRules.Build.cs'];
  expect(JSON.parse(files[rules + '/UapkgShardRules.uplugin']).EnabledByDefault).toBe(true);
  expect(bootstrap).toContain('FModuleManager::Get().LoadModuleChecked(Runtime)');
  expect(bootstrap).not.toMatch(/IUapkgRuntimeLifecycle|UapkgGuard|FTSTicker|UnloadModule/);
  expect(build).not.toMatch(/UapkgGuard|CoreUObject/);
  expect(build).toContain('node.GetStringField("shardType") != "runtime"');
  expect(build).toContain('bool callbacks = node.TryGetBoolField("lifecycle", out var enabled) && enabled;');
  expect(build).toContain('Append(callbacks ? "true" : "false")');
  expect(files[bindings + '/lifecycle/UapkgRuntimeLifecycle.h']).toBeUndefined();
  for (const id of ['v1', 'v2']) {
    const name = runtimeName(token(id));
    const impl = files['Source/UapkgShardRuntime/' + name + '/Private/' + name + '.cpp'];
    expect(impl).toContain('public FDefaultModuleImpl');
    expect(impl).toContain('SupportsDynamicReloading() override { return false; }');
    expect(impl).not.toMatch(/UapkgGuard|StartupModule|ShutdownModule/);
    expect(files[bindings + '/lifecycle/uapkg/lifecycle.hpp']).toContain(name);
  }
});

it('loads all selected runtimes but dispatches callbacks only to their implementers', async () => {
  const { render, hook } = await fixture();
  const descriptor = rules + '/UapkgShardRules.uplugin';
  const before = await render();
  expect(JSON.parse(before[descriptor]).EnabledByDefault).toBe(true);
  expect(before[bindings + '/' + token('v1') + '/runtime.h']).not.toContain('IsEngineReady');
  await put(hook('v1'), 'namespace UAPKG_RUNTIME { void EngineReady() {} }\n');
  const files = await render();
  expect(JSON.parse(files[descriptor])).toMatchObject({
    EnabledByDefault: true,
    Modules: [{ Type: 'Runtime', LoadingPhase: 'EarliestPossible' }],
  });
  const key = token('v1');
  const map = JSON.parse(files[bindings + '/bindings.json']);
  expect(map.nodes[key].lifecycle).toBe(true);
  expect(map.nodes[token('v2')].lifecycle).toBeUndefined();
  expect(files[bindings + '/' + key + '/runtime.h']).toContain('bool IsEngineReady()');
  expect(files[bindings + '/' + key + '/runtime.h']).toContain('bool IsStarted()');
  expect(files[bindings + '/' + key + '/runtime.h']).toContain('bool IsEngineStopping()');
  expect(files[bindings + '/' + key + '/runtime.h']).toContain('bool IsShutdownRequested()');
  const wrappers = Object.entries(files).filter(
    ([path, text]) => path.endsWith('.cxx') && text.includes('/src/lifecycle.cpp'),
  );
  expect(wrappers).toHaveLength(1);
  for (const cb of ['Startup', 'EngineReady', 'EngineStopRequested', 'EngineStopping', 'ShutdownRequested', 'Shutdown'])
    expect(wrappers[0][1]).toContain('Call' + cb + '()');
  const starter = files[bindings + '/lifecycle/uapkg/lifecycle.hpp'];
  expect(starter).toContain(runtimeName(key));
  expect(starter).toContain(runtimeName(token('v2')));
  expect(starter).toEqual(before[bindings + '/lifecycle/uapkg/lifecycle.hpp']);
  const bootstrap = files[rules + '/Source/Private/UapkgShardRules.cpp'];
  expectInOrder(bootstrap, [
    'if (Runtime.Callbacks) WithCallbacks.Add(Id);',
    'Loaded.Add(Name);',
    'if (!WithCallbacks.Contains(Name)) return;',
    'Order.Add(Name);',
    'GetModuleChecked<IUapkgRuntimeLifecycle>',
  ]);
  expect(bootstrap).toContain('OnPostEngineInit.AddRaw');
  expect(bootstrap).toContain('OnEnginePreExit.AddRaw');
  expect(bootstrap).not.toContain('UapkgRt_');
  expect(files[rules + '/Source/UapkgShardRules.Build.cs']).toContain('owner.GenerateHeaderFuncs');
  expect(await render()).toEqual(files);
});

it('scopes both guards to the author and binds inline, source and index calls to the owning runtime', async () => {
  const { render, hook, nodes } = await fixture();
  const guard = 'Source/UapkgShardRuntime/UapkgGuard/';
  const before = await render();
  expect(Object.keys(before).some((p) => p.startsWith(guard))).toBe(false);
  for (const id of ['v1', 'v2']) await put(hook(id), 'namespace UAPKG_RUNTIME {}');
  const files = await render();
  expect(files[guard + 'UapkgGuard.Build.cs']).not.toContain('CoreUObject');
  for (const id of ['v1', 'v2']) {
    const key = token(id);
    const module = runtimeName(key);
    const dir = 'Source/UapkgShardRuntime/' + module + '/';
    const header = files[bindings + '/' + key + '/runtime.h'];
    const unit = Object.entries(files).find(
      ([path, text]) => path.startsWith(dir) && path.endsWith('.cxx') && text.includes('src/lifecycle.cpp'),
    )![1];
    const index = runtimeInclude(key, 'src/Example.cpp', nodes[id], 'index', true);
    expect(files[dir + module + '.Build.cs']).toContain('"UapkgGuard"');
    expect(files[dir + module + '.Build.cs']).not.toContain('CoreUObject');
    expect(header).toContain('if (Entered) Release(Engine)');
    expect(header).toContain('FOperation(const FOperation&) = delete');
    for (const source of [header, unit, index]) {
      for (const name of ['UAPKG_REQUIRE_STARTED', 'UAPKG_REQUIRE_ENGINE_READY']) {
        expect(source).toContain('#pragma push_macro("' + name + '")');
        expect(source).toContain('#define ' + name + '(...) const ::uapkg_runtime_' + key + '::lifecycle::FOperation');
        expect(source).toContain('#pragma pop_macro("' + name + '")');
      }
      expect(source).toContain('return __VA_ARGS__');
    }
  }
  await unlink(hook('v1'));
  const remaining = await render();
  expect(remaining[bindings + '/' + token('v1') + '/runtime.h']).not.toContain('UAPKG_REQUIRE_');
  expect(remaining[guard + 'UapkgGuard.Build.cs']).toBeDefined();
});

it('uses native pre-unload for cancellation and reserves draining for final cleanup, even without logging', async () => {
  const { render, hook } = await fixture();
  await put(hook('v1'), 'namespace UAPKG_RUNTIME {}');
  const files = await render();
  const name = runtimeName(token('v1'));
  const source = files['Source/UapkgShardRuntime/' + name + '/Private/' + name + '.cpp'];
  expectInOrder(source, [
    'Starting;',
    '::CallStartup();',
    '::Started;',
    '::CallEngineReady();',
    '::EngineReady;',
    'EPhase::EngineStopping)',
    '::CallEngineStopRequested();',
    'void EndEngineServices() override',
    'if (!EngineActive) return;',
    'State.Drain(true);',
    '::CallEngineStopping();',
    'void RequestShutdown()',
    'RequestEngineStop();',
    'if (State.Phase.load() >= EPhase::ShuttingDown) return;',
    '::ShuttingDown;',
    '::CallShutdownRequested();',
    'void PreUnloadCallback() override',
    'UapkgGuard::CloseRuntimeCalls();',
    'RequestShutdown();',
    'void ShutdownModule() override',
    'RequestShutdown();',
    'EndEngineServices();',
    'State.Drain(false);',
    '::CallShutdown();',
    '::Stopped;',
  ]);
  expect(source).toContain('counter@1.0.0');
  expect(source).not.toMatch(/NO_LOGGING|UE_BUILD_SHIPPING|SupportsAutomaticShutdown|UnloadModule/);
  expect(source.slice(source.indexOf('void PreUnloadCallback'), source.indexOf('void ShutdownModule'))).not.toContain(
    'Drain(',
  );
  const bootstrap = files[rules + '/Source/Private/UapkgShardRules.cpp'];
  expect(bootstrap).toContain('EModuleChangeReason::ModuleUnloaded');
  expect(bootstrap).toContain('Order.Remove(Name)');
  expect(bootstrap).toContain('Pair.Value.Prepared = false');
  expect(bootstrap).toContain('FUObjectThreadContext::TryGet()');
  expect(bootstrap).toContain('UapkgGuard::SetCapture(nullptr)');
});

it('closes admission across versions before notifying and drains only after broadcasting engine cancellation', async () => {
  const { render, hook } = await fixture();
  for (const id of ['v1', 'v2'])
    await put(hook(id), 'namespace UAPKG_RUNTIME { void EngineStopRequested() {} void ShutdownRequested() {} }');
  const files = await render();
  const bootstrap = files[rules + '/Source/Private/UapkgShardRules.cpp'];
  const shutdown = bootstrap.slice(bootstrap.indexOf('void EngineStopping()'), bootstrap.indexOf('public:'));
  expectInOrder(shutdown, [
    'CloseEngineCalls();',
    'for (',
    '->RequestEngineStop();',
    'for (',
    '->EndEngineServices();',
  ]);
  const guard = files['Source/UapkgShardRuntime/UapkgGuard/Private/UapkgGuard.cpp'];
  expect(guard).toContain('IsEngineExitRequested() || Closing.load() == EPhase::EngineStopping');
  expect(guard).toContain('Gate == EPhase::EngineStopping && Local == EPhase::EngineReady');
  expectInOrder(guard, ['Value = Current();', '++Count;', 'Value = Current();', '--Count;']);
  for (const id of ['v1', 'v2']) {
    const name = runtimeName(token(id));
    const source = files['Source/UapkgShardRuntime/' + name + '/Private/' + name + '.cpp'];
    expect(source).toContain('IsShutdownRequested() { return State.Current() >= UapkgGuard::EPhase::ShuttingDown;');
    expect(source).toContain('IsEngineStopping() { return State.Current() >= UapkgGuard::EPhase::EngineStopping;');
  }
});

it('preserves manual startup handling when the last callback file is removed', async () => {
  const { hook, render } = await fixture();
  const source = rules + '/Source/Private/UapkgShardRules.cpp';
  const ordinary = (await render())[source];
  expect(ordinary).toContain('OnProcessLoadedObjectsCallback().AddRaw(this, &FUapkgLifecycle::BeforeStartup)');
  await put(hook('v1'), 'namespace UAPKG_RUNTIME { void Startup() {} }');
  const bootstrap = (await render())[source];
  expect(bootstrap).toContain('OnProcessLoadedObjectsCallback().AddRaw(this, &FUapkgLifecycle::BeforeStartup)');
  expect(bootstrap).toContain('OnProcessLoadedObjectsCallback().RemoveAll(this)');
  expect(bootstrap).toContain('Name.IsNone() || !IsInGameThread() || Stopping');
  expect(bootstrap).toContain('!Explicit && Plan->Phase != ELoadingPhase::None');
  expect(bootstrap).toContain('Starting.Contains(Runtime)');
  expect(bootstrap.indexOf('Plan.Prepared = true')).toBeLessThan(bootstrap.indexOf('LoadModuleChecked(Runtime)'));
  await unlink(hook('v1'));
  expect((await render())[source]).toBe(ordinary);
});

it('carries both resolved package versions to startup diagnostics without exposing checkout paths', async () => {
  const { hook, render, workspace } = await fixture();
  for (const id of ['v1', 'v2']) await put(hook(id), 'namespace UAPKG_RUNTIME { void Startup() {} }');
  const files = await render();
  const nodes = JSON.parse(files[bindings + '/bindings.json']).nodes;
  for (const [id, version] of [
    ['v1', '1.0.0'],
    ['v2', '2.0.0'],
  ]) {
    expect(nodes[token(id)]).toMatchObject({ name: 'counter', version, lifecycle: true });
  }
  const build = files[rules + '/Source/UapkgShardRules.Build.cs'];
  expect(build).toContain('node.GetStringField("name") + "@" + node.GetStringField("version")');
  expect(build).toContain('Regex.IsMatch(label,');
  expect(build).not.toContain(workspace);
  const bootstrap = files[rules + '/Source/Private/UapkgShardRules.cpp'];
  expect(bootstrap).toContain('Missing += Packages.FindChecked(Runtime)');
  expect(bootstrap).toContain('ELoadingPhase::ToString(Plan.Phase)');
  expect(bootstrap).toContain('uapkg::StartRuntimes() first in StartupModule()');
});

it('keeps one dependency-first fallback across conditional private edges through embedded shards', async () => {
  const { nodes, hook, render } = await fixture();
  nodes.v1.shards = { 'via-modern': 'via-modern' };
  nodes.v1.build = { conditions: [{ withEditor: true, privateShards: ['via-modern'] }] };
  await put(hook('v1'), 'namespace UAPKG_RUNTIME { void Shutdown() {} }');
  const files = await render();
  const direct = files[bindings + '/lifecycle/uapkg/lifecycle.hpp'];
  const ordered = [...direct.matchAll(/LoadModuleChecked\(FName\(TEXT\("([^"]+)"\)/g)].map((m) => m[1]);
  expect(ordered).toEqual([runtimeName(token('v2')), runtimeName(token('v1'))]);
  expect(files[rules + '/Source/UapkgShardRules.Build.cs']).toContain(
    'ActiveChildren(owner, graph, id, false, inspect: true)',
  );
});

it('keeps the vendored starter identical when consumers arrive in a different order', async () => {
  const { consumers, render, hook } = await fixture();
  for (const id of ['v1', 'v2']) await put(hook(id), 'namespace UAPKG_RUNTIME { void Startup() {} }');
  consumers.shift();
  const before = await render();
  consumers.reverse();
  expect(await render()).toEqual(before);
});

it('rejects reserved lifecycle units in embedded shards and incorrect casing', async () => {
  const { hook, render, nodes } = await fixture();
  await put(hook('via-modern'), 'namespace UAPKG_EMBEDDED {}');
  await expect(render()).rejects.toThrow('reserved for runtime');
  await unlink(hook('via-modern'));
  await put(join(nodes.v1.directory, 'src/Lifecycle.cpp'), 'namespace UAPKG_RUNTIME {}');
  await expect(render()).rejects.toThrow('exact path');
});

it('preserves built plugin files across verify, refresh, lifecycle removal and reinstallation', async () => {
  const { workspace, read, install, verify, hook } = await fixture();
  const file = hook('v2');
  await put(file, 'namespace UAPKG_RUNTIME { void Startup() {} }');
  await install();
  const extras = ['Binaries/Win64/module.dll', 'Intermediate/Build/Win64/UapkgConsumers.inl'];
  for (const extra of extras) await put(join(workspace, rules, extra), 'unreal');
  await verify();
  await install();
  await unlink(file);
  await install();
  await verify();
  expect(JSON.parse(await read('UapkgShardRules.uplugin')).EnabledByDefault).toBe(true);
  expect(await read('Source/Private/UapkgShardRules.cpp')).not.toContain('UapkgGuard');
  await expect(readFile(join(workspace, bindings, 'lifecycle/UapkgRuntimeLifecycle.h'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await writeShardBindings(workspace, [], {}, false, undefined, 'vendor');
  await expect(read('UapkgShardRules.uplugin')).rejects.toMatchObject({ code: 'ENOENT' });
  await verifyVendorShardBindings(workspace, [], {});
  await put(file, 'namespace UAPKG_RUNTIME { void EngineStopping() {} }');
  await install();
  await verify();
  for (const extra of extras) expect(await read(extra)).toBe('unreal');
  await put(join(workspace, rules, 'Source/Private/UapkgShardRules.cpp'), 'user edit');
  await expect(install()).rejects.toThrow('modified');
  await expect(verify()).rejects.toThrow('modified');
});

it('rejects a redirected build directory without touching its target', async () => {
  const { workspace, install, verify, hook } = await fixture();
  await put(hook('v1'), 'namespace UAPKG_RUNTIME { void Shutdown() {} }');
  await install();
  const target = join(workspace, 'local');
  await put(join(target, 'source.cpp'), 'developer');
  await symlink(target, join(workspace, rules, 'Binaries'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(install()).rejects.toThrow('file or link');
  await expect(verify()).rejects.toThrow('file or link');
  expect(await readFile(join(target, 'source.cpp'), 'utf8')).toBe('developer');
});

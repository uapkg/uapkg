import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { UAPKG_BUILD_METADATA } from '../../src/build/BuildMetadata.ts';
import { collectDebugEnvironment, parseToolVersion } from '../../src/cli/DebugEnvironment.ts';
import * as DebugInfo from '../../src/cli/DebugInfo.ts';
import * as CommandLine from '../../src/cli/parseCommandLine.ts';
import { runUAPKGCLI } from '../../src/cli/runUAPKGCLI.ts';

const directories: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uapkg-debug-info-'));
  directories.push(root);
  return { root, cwd: path.join(root, 'game'), profile: path.join(root, 'profile') };
}
function write(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
function context() {
  return {
    schemaVersion: 1,
    launcherVersion: '0.1.0',
    launcherPath: path.join(os.tmpdir(), 'uapkg launcher', 'uapkg.exe'),
    installMethod: 'standalone',
    globalSettingsState: 'available',
    globalCliVersion: '2.0.0',
    projectCliVersion: '3.0.0',
    projectState: 'pinned',
    overrideCliVersion: UAPKG_BUILD_METADATA.packageVersion,
    selectedCliVersion: UAPKG_BUILD_METADATA.packageVersion,
    selectionReason: 'override',
    engineKind: 'node',
    offline: true,
  };
}
const collect = async () => ({
  status: 'available' as const,
  tools: { Node: '26.0.0', npm: '12.2.2', pnpm: 'Not Found', Git: '2.55.0' },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('debug-info routing', () => {
  it.each([
    [[], false],
    [['--debug-info'], true],
    [['install', '--debug-info'], true],
    [['--debug-info=true', 'unknown'], true],
    [['--debug-info', '--debug-info=false'], false],
    [['--no-debug-info', '--debug-info'], true],
    [['--debug-info', '--no-debug-info'], false],
    [['install', '--', '--debug-info'], false],
    [['--registry', '--debug-info'], false],
    [['--config', '--debug-info', 'install'], false],
    [['--min-release-age', '--debug-info', 'install'], false],
    [['--min-release-age', '0', '--debug-info'], true],
    [['--registry', '--', '--debug-info'], false],
    [['--config', '--', '--debug-info'], false],
    [['--debug-info', '--help'], false],
    [['--debug-info', '--version'], false],
    [['--debug-info', '--', '--help'], true],
  ] as const)('respects flags and literal arguments %j', (args, expected) => {
    expect(DebugInfo.requestsDebugInfo(args)).toBe(expected);
  });

  it.each([{ args: ['--debug-info'] }, { args: ['install', '--debug-info'] }])(
    'returns diagnostics before parsing or dispatching %j',
    async ({ args }) => {
      const report = vi.spyOn(DebugInfo, 'runDebugInfo').mockResolvedValue(0);
      const parse = vi.spyOn(CommandLine, 'parseUAPKGCommandLine');
      expect(await runUAPKGCLI(['node', 'cli.js', ...args])).toBe(0);
      expect(report).toHaveBeenCalledOnce();
      expect(parse).not.toHaveBeenCalled();
    },
  );
});

describe('copyable diagnostic report', () => {
  it('reports a layered config default separately from the global default', async () => {
    const f = fixture();
    const report = await DebugInfo.renderDebugInfo({
      ...f,
      collect,
      environment: {
        UAPKG_LAUNCHER_CONTEXT: JSON.stringify({
          ...context(),
          selectionReason: 'global-default',
          configCliVersion: '3.0.0',
          configSource: 'local',
        }),
      },
    });
    expect(report).toContain('Global CLI version: 2.0.0');
    expect(report).toContain('Config CLI version: 3.0.0');
    expect(report).toContain('Config source: local');
    expect(report).toContain('Selection reason: config-default');
  });

  it('reports authoritative launcher selection and only allowlisted environment fields', async () => {
    const f = fixture();
    const report = await DebugInfo.renderDebugInfo({
      ...f,
      collect,
      environment: { UAPKG_LAUNCHER_CONTEXT: JSON.stringify({ ...context(), secret: 'context-secret' }) },
    });
    expect(report).toContain('UAPKG debug information');
    expect(report).toContain('Launcher version: 0.1.0');
    expect(report).toContain(`Launcher path: ${context().launcherPath}`);
    expect(report).toContain(`CLI path: ${path.resolve(process.argv[1]!)}`);
    expect(report).toContain('Installation owner: standalone');
    expect(report).not.toContain('CLI source:');
    expect(report).toContain('Global CLI version: 2.0.0');
    expect(report).toContain('Project CLI pin: 3.0.0');
    expect(report).toContain(`Explicit CLI override: ${UAPKG_BUILD_METADATA.packageVersion}`);
    expect(report).toContain('Selection reason: override');
    expect(report).toContain('Engine kind: node');
    expect(report).toContain('Offline: yes');
    expect(report).toContain(`Running Node: ${process.versions.node}`);
    expect(report).toContain('Node: 26.0.0');
    expect(report).toContain('pnpm: Not Found');
    expect(report).not.toMatch(/private-token|context-secret|private-package|private-version/);
    expect(report).not.toContain('/private/');
    expect(report).not.toContain('\x1b');
    expect(fs.readdirSync(f.root)).toEqual([]);
  });

  it.each(['malformed JSON', JSON.stringify({ ...context(), selectedCliVersion: '999.0.0' })])(
    'ignores invalid or stale launcher context',
    async (raw) => {
      const f = fixture();
      write(path.join(f.profile, 'config.json'), {
        launcher: { defaultCliVersion: '4.0.0' },
      });
      const report = await DebugInfo.renderDebugInfo({ ...f, collect, environment: { UAPKG_LAUNCHER_CONTEXT: raw } });
      expect(report).toContain('Launcher context: unavailable (invalid or stale)');
      expect(report).toContain('Global CLI version: 4.0.0');
      expect(report).toContain('Selection reason: direct engine');
      expect(report).toContain('Launcher path: unavailable');
      expect(report).toContain(`CLI path: ${path.resolve(process.argv[1]!)}`);
      expect(report).not.toContain('999.0.0');
    },
  );

  it('uses only global launcher settings and skips plugins during direct-engine pin discovery', async () => {
    const f = fixture();
    write(path.join(f.profile, 'config.json'), {
      launcher: { defaultCliVersion: '2.0.0' },
      registry: 'private-registry',
    });
    write(path.join(f.cwd, 'uapkg.json'), { kind: 'project', uapkgVersion: '3.0.0' });
    const plugin = path.join(f.cwd, 'Plugins', 'PrivateProjectName');
    write(path.join(plugin, 'uapkg.json'), { kind: 'plugin', uapkgVersion: '99.0.0' });
    write(path.join(plugin, '.uapkg', 'config.json'), {
      launcher: { defaultCliVersion: '99.0.0' },
    });
    const report = await DebugInfo.renderDebugInfo({ ...f, cwd: plugin, collect, environment: {} });
    expect(report).not.toContain('CLI source:');
    expect(report).toContain('Global CLI version: 2.0.0');
    expect(report).toContain('Project CLI pin: 3.0.0');
    expect(report).not.toMatch(/99\.0\.0|private-registry|PrivateProjectName/);
    write(path.join(plugin, 'nested', 'uapkg.json'), { kind: 'project' });
    expect(
      await DebugInfo.renderDebugInfo({ ...f, cwd: path.join(plugin, 'nested'), collect, environment: {} }),
    ).toContain('Project CLI pin: unpinned');
  });

  it('returns a partial report without exposing malformed configuration or collection failures', async () => {
    const f = fixture();
    write(path.join(f.profile, 'config.json'), { launcher: { defaultCliVersion: 'private-invalid-source' } });
    write(path.join(f.cwd, 'uapkg.json'), { kind: 'project', uapkgVersion: 'private-invalid-pin' });
    const report = await DebugInfo.renderDebugInfo({
      ...f,
      environment: {},
      collect: async () => {
        throw new Error('private-command-output');
      },
    });
    expect(report).toContain('Global settings: unavailable');
    expect(report).toContain('Project CLI pin: unavailable');
    expect(report).toContain('Environment collection: unavailable');
    expect(report).not.toMatch(/private-invalid|private-command-output/);
  });

  it('reports an explicit null launcher object as invalid global settings', async () => {
    const f = fixture();
    write(path.join(f.profile, 'config.json'), { launcher: null });
    const report = await DebugInfo.renderDebugInfo({ ...f, collect, environment: {} });
    expect(report).toContain('Global settings: unavailable');
    expect(report).not.toContain('CLI source:');
  });

  it('removes control sequences and home paths from probe values', async () => {
    const f = fixture();
    vi.spyOn(os, 'type').mockReturnValue('\x1b[31mOS\x1b[0m\n/home/private/machine');
    const report = await DebugInfo.renderDebugInfo({
      ...f,
      home: '/home/private',
      environment: {},
      collect,
    });
    expect(report).toContain('OS: OS ~/machine');
    expect(report).not.toContain('/home/private');
    expect(report).not.toContain('\x1b');
  });

  it('shows full launcher paths without home redaction or truncation', async () => {
    const f = fixture();
    const launcherPath = `C:\\Users\\example\\${'long directory\\'.repeat(20)}uapkg.exe`;
    const report = await DebugInfo.renderDebugInfo({
      ...f,
      home: 'C:\\Users\\example',
      collect,
      environment: { UAPKG_LAUNCHER_CONTEXT: JSON.stringify({ ...context(), launcherPath }) },
    });
    expect(report).toContain(`Launcher path: ${launcherPath}`);
  });
});

describe('isolated environment collection', () => {
  const entry = pathToFileURL(path.resolve(import.meta.dirname, '../../src/cli/DebugEnvironment.ts')).href;
  const worker = (script: string) => ({
    executable: process.execPath,
    args: ['--conditions=uapkg-source', '--input-type=module', '-e', script],
  });
  const probes = worker(`import {runToolWorker} from ${JSON.stringify(entry)}; await runToolWorker();`);
  const run = `import {runEnvironmentCollector} from ${JSON.stringify(entry)}; await runEnvironmentCollector(${JSON.stringify(probes)});`;
  const collector = worker(run);

  function toolDirectory() {
    const { root } = fixture();
    const bin = path.join(root, 'tools %NO_SUCH_VAR% & spaces ü');
    fs.mkdirSync(bin);
    vi.stubEnv('PATH', bin);
    return (name: string, stdout: string, code = 0) => {
      const windows = process.platform === 'win32';
      const file = path.join(bin, name + (windows ? '.cmd' : ''));
      const script = windows
        ? `@echo off\r\necho ${stdout}\r\nexit /b ${code}\r\n`
        : `#!/bin/sh\nprintf '%s\\n' '${stdout}'\nexit ${code}\n`;
      fs.writeFileSync(file, script, { mode: 0o755 });
    };
  }

  it('distinguishes tools missing on PATH from the running runtime', async () => {
    vi.stubEnv('PATH', '');
    expect(await collectDebugEnvironment(collector)).toEqual({
      status: 'available',
      tools: { Node: 'Not Found', npm: 'Not Found', pnpm: 'Not Found', Git: 'Not Found' },
    });
  });

  it.runIf(process.platform === 'win32').each([
    ['missing binding', 'undefined', 'Windows FFI unavailable'],
    ['binding access', 'fail()', 'Windows FFI unavailable'],
    ['opening kernel32', '({ dlopen: fail })', 'Windows job setup failed'],
    ['job creation', 'job(0, 1, 1)', 'Windows job setup failed'],
    ['setting kill on close', 'job(1, 0, 1)', 'Windows job setup failed'],
    ['assigning the collector', 'job(1, 1, 0)', 'Windows job setup failed'],
  ])('does not launch tools on failure during %s', async (_stage, binding, failure) => {
    toolDirectory();
    const marker = path.join(process.env.PATH!, 'started');
    fs.writeFileSync(path.join(process.env.PATH!, 'node.cmd'), '@echo off\r\necho started > "%~dp0started"\r\n');
    const result = await collectDebugEnvironment(
      worker(`
      const original = process.getBuiltinModule;
      const fail = () => { throw Error('private-error'); };
      const job = (create, configure, assign) => ({
        dlopen: () => ({
          lib: { close() {} },
          functions: {
            CreateJobObjectW: () => create,
            SetInformationJobObject: () => configure,
            OpenProcess: () => 1,
            CloseHandle: () => 1,
            AssignProcessToJobObject: () => assign,
          },
        }),
      });
      process.getBuiltinModule = name => name === 'node:ffi' ? ${binding} : original(name);
      ${run}
    `),
    );
    expect(result).toEqual({ status: 'unavailable', failure, tools: {} });
    expect(fs.existsSync(marker)).toBe(false);
    const report = await DebugInfo.renderDebugInfo({ ...fixture(), collect: async () => result });
    expect(report).toContain('Collection failure: ' + failure);
    expect(report).toContain('GiB total');
    expect(report).not.toMatch(/private-error|timed out/);
  });

  it.runIf(process.platform === 'win32')('respects disabled FFI before starting a fresh worker', async () => {
    const { root } = fixture();
    const marker = path.join(root, 'started');
    const unexpected = worker(`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'started');`);
    const child = worker(`
      import { collectDebugEnvironment } from ${JSON.stringify(entry)};
      const result = await collectDebugEnvironment(${JSON.stringify(unexpected)});
      process.send(result.failure === 'Windows FFI unavailable' ? 'ffi-unavailable' : 'unexpected');
    `);
    child.args.unshift('--no-experimental-ffi');
    expect(await collectDebugEnvironment(child)).toEqual({
      status: 'unavailable',
      failure: 'Windows FFI unavailable',
      tools: {},
    });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('gates probes on membership in the exact job', async () => {
    toolDirectory();
    const marker = path.join(process.env.PATH!, 'started');
    fs.writeFileSync(path.join(process.env.PATH!, 'node.cmd'), '@echo started > "%~dp0started"\r\n');
    const result = await collectDebugEnvironment(
      worker(`
        const original = process.getBuiltinModule;
        process.getBuiltinModule = name => name !== 'node:ffi' ? original(name) : {
          dlopen: () => ({ lib:{ close() {} }, functions:{
            CreateJobObjectW: () => 17n, SetInformationJobObject: () => 1,
            OpenProcess: () => 37n, AssignProcessToJobObject: () => 1, CloseHandle: () => 1,
            IsProcessInJob: (p, job, member) => {
              member.writeInt32LE(job === 17n ? 0 : 1);
              return 1;
            },
          } }),
        };
        ${run}
      `),
    );
    expect(result).toEqual({ status: 'unavailable', failure: 'Windows job setup failed', tools: {} });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.runIf(process.platform === 'win32').each(['query', 'termination', 'busy'])(
    'reports unconfirmed cleanup and keeps results when the job reports %s failure',
    async (mode) => {
      toolDirectory();
      // No external commands in this fault injection. Use the real IPC and worker exit paths.
      const result = await collectDebugEnvironment(
        worker(`
          const mode = ${JSON.stringify(mode)};
          const original = process.getBuiltinModule;
          process.getBuiltinModule = name => name !== 'node:ffi' ? original(name) : {
            dlopen: () => ({ lib:{ close() {} }, functions:{
              CreateJobObjectW: () => 1n, SetInformationJobObject: () => 1,
              OpenProcess: () => 2n, CloseHandle: () => 1, AssignProcessToJobObject: () => 1,
              IsProcessInJob: (_, job, member) => member.writeInt32LE(1),
              QueryInformationJobObject: (_, kind, stats) => {
                if (mode === 'query') return 0;
                stats.writeUInt32LE(1, 40);
                return 1;
              },
              TerminateJobObject: () => mode === 'termination' ? 0 : 1,
            } }),
          };
          ${run}
        `),
      );
      expect(result).toEqual({
        status: 'partial',
        failure: 'Windows probe cleanup unconfirmed',
        tools: { Node: 'Not Found', npm: 'Not Found', pnpm: 'Not Found', Git: 'Not Found' },
      });
      const report = await DebugInfo.renderDebugInfo({ ...fixture(), collect: async () => result });
      expect(report).toContain('Collection failure: Windows probe cleanup unconfirmed');
    },
    15000,
  );

  it('rejects a missing cleanup acknowledgement and discards late results', async () => {
    const result = await collectDebugEnvironment(
      worker(`
        process.on('message', message => {
          if (message === 'start') process.send({tool:'Git',value:'2.42.0'});
          if (message === 'stop') {
            process.send({tool:'npm',value:'11.0.0'});
            process.disconnect();
          }
        });
        process.send('supervised');
      `),
      10000,
      300,
    );
    expect(result.status).toBe('partial');
    expect(result.failure).toBe('Windows probe cleanup unconfirmed');
    expect(result.tools.Git).toBe('2.42.0');
    expect(result.tools.npm).toBe('unavailable (timed out)');
  });

  it('bounds an unresponsive supervisor with the original overall deadline', async () => {
    const started = Date.now();
    const result = await collectDebugEnvironment(
      worker("process.on('message', () => {}); process.send('supervised');"),
      4000,
      100,
    );
    expect(result.failure).toBe('Windows probe cleanup unconfirmed');
    expect(Date.now() - started).toBeLessThan(8000);
  }, 10000);

  it.runIf(process.platform === 'win32')('keeps versions received before a contained worker crashes', async () => {
    toolDirectory();
    const crashing = worker(`
      process.once('message', () => {
        process.send({tool:'Git',value:'2.42.0'}, () => process.exit(1));
      });
      process.send('ready');
    `);
    const result = await collectDebugEnvironment(
      worker(
        `import {runEnvironmentCollector} from ${JSON.stringify(entry)}; await runEnvironmentCollector(${JSON.stringify(crashing)});`,
      ),
    );
    expect(result).toEqual({ status: 'partial', tools: { Git: '2.42.0' } });
  });

  it.runIf(process.platform === 'win32').each(['return', 'hang'])(
    'stops a background descendant without inherited pipes when the tool chooses to %s',
    async (mode) => {
      const writeTool = toolDirectory();
      const bin = process.env.PATH!;
      writeTool('git', 'git version 2.42.0');
      fs.writeFileSync(path.join(bin, 'npm.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0launcher.cjs"\r\n`);
      fs.writeFileSync(
        path.join(bin, 'launcher.cjs'),
        `
        const child = require('node:child_process').fork(require('node:path').join(__dirname,'background.cjs'), [], {
          stdio: ['ignore','ignore','ignore','ipc'], windowsHide: true
        });
        child.once('message', () => {
          child.disconnect();
          child.unref();
          if (${mode === 'hang'}) setInterval(() => {}, 1000);
          else console.log('11.0.0');
        });
      `,
      );
      fs.writeFileSync(
        path.join(bin, 'background.cjs'),
        `
        const fs = require('node:fs'), path = require('node:path');
        fs.writeFileSync(path.join(__dirname,'armed'), String(process.pid));
        process.send('ready');
        setTimeout(() => fs.writeFileSync(path.join(__dirname,'late'), 'unexpected'), 21_000);
      `,
      );
      // The batch wrapper starts two Node processes before the child is armed.
      // Exercise the real Windows deadlines and schedule its write beyond them.
      const result = await collectDebugEnvironment(collector);
      expect(result.failure).toBeUndefined();
      expect(result.tools.Git).toBe('2.42.0');
      expect(result.tools.npm).toBe(mode === 'hang' ? 'unavailable (timed out)' : '11.0.0');
      const pid = Number(fs.readFileSync(path.join(bin, 'armed'), 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect(fs.existsSync(path.join(bin, 'late'))).toBe(false);
    },
    25000,
  );

  it('does not print arbitrary collector failure text or accept a late setup failure', async () => {
    const early = await collectDebugEnvironment(worker("process.send('private-reason')"));
    expect(early).toEqual({ status: 'unavailable', tools: {} });
    const late = await collectDebugEnvironment(
      worker(`
      process.once('message', () => {
        process.send('job-failed');
        process.send({tool:'Node', value:'v26.14.0'});
      });
      process.send('ready');
    `),
    );
    expect(late).toEqual({ status: 'partial', tools: { Node: 'v26.14.0' } });
  });

  it('keeps good results when a tool exits unsuccessfully or emits private text', async () => {
    const writeTool = toolDirectory();
    writeTool('node', 'v24.0.1');
    writeTool('npm', 'private-token');
    writeTool('pnpm', '9.8.7', 1);
    writeTool('git', 'git version 2.55.0.windows.3');
    const result = await collectDebugEnvironment(collector);
    expect(result).toEqual({
      status: 'partial',
      tools: { Node: 'v24.0.1', npm: 'unavailable', pnpm: 'unavailable', Git: '2.55.0.windows.3' },
    });
    const report = await DebugInfo.renderDebugInfo({ ...fixture(), collect: async () => result });
    expect(report).toContain('Environment collection: partial');
    expect(report).toContain('Git: 2.55.0.windows.3');
    expect(report).not.toContain('private-token');
  }, 15000);

  it('limits output per tool and never publishes an oversized value', async () => {
    const writeTool = toolDirectory();
    writeTool('git', 'git version 2.41.0');
    const windows = process.platform === 'win32';
    fs.writeFileSync(
      path.join(process.env.PATH!, windows ? 'npm.cmd' : 'npm'),
      windows
        ? '@echo off\r\nfor /L %%I in (1,1,2048) do @echo private-probe-output\r\n'
        : '#!/bin/sh\ni=0; while [ "$i" -lt 2048 ]; do echo private-probe-output; i=$((i+1)); done\n',
      { mode: 0o755 },
    );
    const result = await collectDebugEnvironment(collector);
    expect(result.status).toBe('partial');
    expect(result.tools.npm).toBe('unavailable');
    expect(result.tools.Git).toBe('2.41.0');
    expect(JSON.stringify(result)).not.toContain('private-probe-output');
  }, 15000);

  it('accepts only a bounded, single version and strips platform decoration', () => {
    expect(parseToolVersion('Git', 'git version 2.50.1 (Apple Git-155)\n')).toBe('2.50.1');
    expect(parseToolVersion('npm', '10.0.0-beta.0\r\n')).toBe('10.0.0-beta.0');
    for (const text of ['v2.0.0\nprivate-token', '\x1b[0m2.0.0', '/private/tool 2.0.0', '1.2.3-' + 'x'.repeat(150)]) {
      expect(parseToolVersion('Node', text)).toBeUndefined();
    }
  });

  it('blocks automatic runtime downloads and debug logging in the collector', async () => {
    vi.stubEnv('ENVINFO_DEBUG', 'trace');
    const result = await collectDebugEnvironment(
      worker(`
      const e=process.env;
      if (e.ENVINFO_DEBUG || e.NODE_OPTIONS || e.NODE_PATH ||
          [e.COREPACK_ENABLE_NETWORK,e.COREPACK_ENABLE_DOWNLOAD_PROMPT,
           e.COREPACK_ENABLE_PROJECT_SPEC,e.COREPACK_ENABLE_AUTO_PIN].some(v=>v!=='0')) process.exit(1);
      process.once('message', start => {
        if (start !== 'start') process.exit(1);
        for(const tool of ['Node','npm','pnpm','Git']) process.send({tool,value:'Not Found'});
      });
      process.send('ready');
    `),
    );
    expect(result.status).toBe('available');
  });

  it('retains early results and bounds concurrent stalls with a single deadline', async () => {
    const result = await collectDebugEnvironment(
      worker(`
      process.once('message', () => {
        process.send({tool:'Git',value:'2.42.0'});
        process.send({tool:'Git',value:'4.0.1'});
        process.send({tool:'npm',value:'private-version'});
        process.send({tool:'private-tool',value:'4.0.0'});
        setInterval(()=>{},1000);
      });
      process.send('ready');
    `),
      10000,
      200,
    );
    expect(result).toEqual({
      status: 'partial',
      tools: { Node: 'unavailable (timed out)', npm: 'unavailable', pnpm: 'unavailable (timed out)', Git: '2.42.0' },
    });
    const report = await DebugInfo.renderDebugInfo({ ...fixture(), collect: async () => result });
    expect(report).toContain('pnpm: unavailable (timed out)');
    expect(report).not.toMatch(/private-|CPU: unavailable|Memory: unavailable/);
  });

  it('bounds a collector stuck before startup and still reports native system information', async () => {
    const started = Date.now();
    const result = await collectDebugEnvironment(worker('setInterval(() => {}, 1000)'), 100);
    expect(result).toEqual({ status: 'unavailable', failure: 'Collector startup timed out', tools: {} });
    expect(Date.now() - started).toBeLessThan(4_000);
    const report = await DebugInfo.renderDebugInfo({ ...fixture(), collect: async () => result });
    expect(report).toContain('Environment collection: unavailable');
    expect(report).toContain('Collection failure: Collector startup timed out');
    expect(report).not.toContain('unavailable (timed out)');
    expect(report).toContain('GiB total');
    expect(report).toContain(os.release());
  });

  it('never treats empty, malformed, or incomplete collector output as successful', async () => {
    expect((await collectDebugEnvironment(worker('process.stdout.write("{}")'))).status).toBe('unavailable');
    expect(
      await collectDebugEnvironment(
        worker(`
          process.once('message', () => {
            process.send({tool:'Node',value:'v24.1.2'});
            process.exitCode=1;
          });
          process.send('ready');
        `),
      ),
    ).toEqual({ status: 'partial', tools: { Node: 'v24.1.2' } });
  });
});

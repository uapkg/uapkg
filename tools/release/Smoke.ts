import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJson, runChecked } from '../../packages/uapkg/build/EnginePackage.ts';
import { smokePackagedTerminal } from './PackagedTerminalSmoke.ts';
import { currentPlatform, safeEngineCommand, type EngineDescriptor } from './ReleaseArtifacts.ts';

export function assertPackagedDiagnostics(
  output: { stdout: string; stderr: string },
  expected: { cliPath: string; secret: string; utilitiesAvailable: boolean },
): void {
  const collected = output.stdout.includes('Environment collection: available');
  const unavailable = output.stdout.includes('Environment collection: unavailable');
  if (
    !output.stdout.includes('UAPKG debug information') ||
    !output.stdout.includes('System:') ||
    (!collected && (expected.utilitiesAvailable || !unavailable))
  )
    throw new Error('Packaged diagnostics did not collect environment information successfully.');
  if (!output.stdout.includes(`CLI path: ${expected.cliPath}\n`))
    throw new Error('Packaged diagnostics did not report the executing CLI location.');
  if (`${output.stdout}${output.stderr}`.includes(expected.secret))
    throw new Error('Packaged diagnostics exposed a private environment value.');
}

/** Capture each frame even in CI, and wait for observable rendering/input readiness. */
export function renderInkSmoke(): string {
  return `const {PassThrough} = await import('node:stream');
const React = (await import(pathToFileURL(require.resolve('react')).href)).default;
const {render, Text, useInput} = await import(pathToFileURL(require.resolve('ink')).href);
const input = new PassThrough();
const output = new PassThrough();
const errors = new PassThrough();
const rawModes = [];
const initialFrame = Promise.withResolvers();
const updatedFrame = Promise.withResolvers();
const inputReady = Promise.withResolvers();
input.isTTY = true; input.setRawMode = value => {rawModes.push(value); return input;};
input.ref = () => input; input.unref = () => input;
output.isTTY = true; output.columns = 80; output.rows = 24;
let rendered = '';
output.on('data', data => {
  rendered += data.toString();
  if (rendered.includes('release-render-ready')) initialFrame.resolve();
  if (rendered.includes('release-input-ok')) updatedFrame.resolve();
});
function Probe() {
  const [text, setText] = React.useState('release-render-ready');
  useInput(value => {if (value === 'x') setText('release-input-ok');});
  React.useEffect(() => {inputReady.resolve();}, []);
  return React.createElement(Text, null, text);
}
async function waitForProbe(promise, phase) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for Ink ' + phase)), 5000);
    })]);
  } finally {clearTimeout(timer);}
}
// Ink normally suppresses intermediate frames in CI. Its supported debug mode
// records every frame so both the first render and input-driven update are tested.
const screen = render(React.createElement(Probe), {stdin:input,stdout:output,stderr:errors,debug:true,exitOnCtrlC:false,patchConsole:false});
try {
  await waitForProbe(Promise.all([initialFrame.promise, inputReady.promise]), 'initial render and input setup');
  input.write('x');
  await waitForProbe(updatedFrame.promise, 'input-driven render');
} finally {
  screen.unmount();
  await screen.waitUntilExit();
}
assert.match(rendered, /release-render-ready/); assert.match(rendered, /release-input-ok/);
assert.equal(rawModes.includes(true), true); assert.equal(rawModes.at(-1), false);
`;
}

/** Headless hosts may provide secure kernel storage even when D-Bus is absent. */
export function renderHeadlessCredentialSmoke(): string {
  return `let secureStorageUnavailable = false;
try {
  await new api.CredentialStore(undefined, 'uapkg.cli.release-smoke-headless').assertAvailable();
} catch (error) {
  assert.equal(
    error instanceof Error ? error.message : undefined,
    'Secure operating-system credential storage is unavailable. UAPKG will not save login secrets in plaintext.',
    'Headless credential storage must either pass a secure round-trip or report its supported unavailable result.',
  );
  secureStorageUnavailable = true;
}
if (process.env.UAPKG_RELEASE_SMOKE_REQUIRE_UNAVAILABLE === '1') {
  assert.equal(secureStorageUnavailable, true, 'The isolated credential-store probe must exercise unavailable secure storage.');
}
`;
}

export function renderRuntimeSmoke(engineRoot: string, keyring: boolean, virtual = false): string {
  return `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const engineRoot = ${virtual ? 'import.meta.dirname' : JSON.stringify(engineRoot)};
const require = createRequire(path.join(engineRoot, 'package.json'));
const api = await import(${virtual ? "new URL('./dist/index.js', import.meta.url)" : JSON.stringify(pathToFileURL(path.join(engineRoot, 'dist/index.js')).href)});
assert.equal(typeof api.runUAPKGCLI, 'function');
assert.equal(typeof api.CredentialStore, 'function');
const { createClientInvocation } = await import(pathToFileURL(path.join(engineRoot, 'dist/client-context.js')).href);
let raw;
if (process.platform === 'win32') {
  const value = execFileSync('reg.exe', ['query', 'HKLM\\\\SOFTWARE\\\\Microsoft\\\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {encoding:'utf8'});
  raw = /MachineGuid\\s+REG_SZ\\s+(\\S+)/i.exec(value)?.[1];
} else if (process.platform === 'darwin') {
  const value = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {encoding:'utf8'});
  raw = /"IOPlatformUUID"\\s*=\\s*"([^"]+)"/.exec(value)?.[1];
} else {
  for (const file of ['/var/lib/dbus/machine-id', '/etc/machine-id']) {
    try { raw = fs.readFileSync(file, 'utf8').trim(); } catch {}
    if (raw) break;
  }
}
assert.ok(raw, 'Qualification requires an independent OS identity source');
const hex = createHash('sha256').update('uapkg:installation-id:v1').update(Buffer.from([0])).update(raw).digest('hex');
const expectedId = hex.slice(0,8)+'-'+hex.slice(8,12)+'-8'+hex.slice(13,16)+'-'+((parseInt(hex[16],16)&3)|8).toString(16)+hex.slice(17,20)+'-'+hex.slice(20,32);
const identity = await createClientInvocation({cliVersion:'1.0.0',command:'version',distributionChannel:'native',profileRoot:process.cwd()});
assert.ok(identity.installationId === expectedId, 'Packaged machine-ID addon or derivation failed');
const browser = await import(pathToFileURL(require.resolve('open')).href);
assert.equal(typeof browser.default, 'function');
if (process.platform === 'linux') assert.equal(fs.existsSync(path.join(path.dirname(require.resolve('open')), 'xdg-open')), true);
if (process.env.UAPKG_SEA_OPEN_HELPER) assert.match(execFileSync(process.env.UAPKG_SEA_OPEN_HELPER, ['--version'], {encoding:'utf8'}), /xdg-open/);
${renderInkSmoke()}
execFileSync('git', ['init', '--quiet'], {cwd:process.cwd(), stdio:'pipe'});
assert.equal(execFileSync('git',['rev-parse','--is-inside-work-tree'],{cwd:process.cwd(),encoding:'utf8'}).trim(),'true');
if (${JSON.stringify(keyring)}) await new api.CredentialStore(undefined, 'uapkg.cli.release-smoke').assertAvailable();
if (process.env.UAPKG_RELEASE_SMOKE_HEADLESS === '1') {
  // A missing service must not be confused with an unloadable musl native addon.
  const keyring = await import(pathToFileURL(require.resolve('@napi-rs/keyring')).href);
  assert.equal(typeof (keyring.Entry ?? keyring.default?.Entry), 'function');
  ${renderHeadlessCredentialSmoke()}
}
console.log('Engine smoke passed: public exports, dynamic imports, TypeScript/esbuild, browser assets, Ink input/render, Git/filesystem${keyring ? ', secure keyring' : ''}.');
`;
}

export function smokeEngine(
  root: string,
  options: { keyring?: boolean; native?: boolean; launcher?: string } = {},
): void {
  const engineRoot = path.resolve(root);
  const descriptor = options.native ? readJson<EngineDescriptor>(path.join(engineRoot, 'engine.json')) : undefined;
  if (descriptor && descriptor.platform !== currentPlatform())
    throw new Error(
      `Engine platform ${descriptor.platform} differs from the qualification runtime ${currentPlatform()}.`,
    );
  const version = descriptor?.version ?? readJson<{ version: string }>(path.join(engineRoot, 'package.json')).version;
  const command = descriptor
    ? safeEngineCommand(engineRoot, descriptor)
    : { executable: process.execPath, args: [path.join(engineRoot, 'dist/cli.js')] };
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'uapkg-release-smoke-'));
  const cwd = path.join(scratch, 'project with spaces ü');
  mkdirSync(cwd);
  const emptyPath = path.join(scratch, 'no system binaries');
  mkdirSync(emptyPath);
  const env = {
    ...process.env,
    UAPKG_NO_TELEMETRY: '1',
    NODE_OPTIONS: '',
    NODE_PATH: '',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
  try {
    const output = runChecked(command.executable, [...command.args, '--version'], cwd, env);
    if (output.trim() !== version) throw new Error(`Unexpected engine version: ${output.trim()}`);
    runChecked(command.executable, [...command.args, '--help'], cwd, env);
    // Normal collection must work without host Node/npm. With all system utilities
    // removed as well, the supported unavailable result must still be safe and useful.
    const diagnosticSentinel = 'uapkg-release-smoke-private-environment-value';
    for (const [utilitiesAvailable, diagnosticEnv] of [
      [true, env],
      [false, { ...env, PATH: emptyPath }],
    ] as const) {
      const diagnostic = spawnSync(command.executable, [...command.args, '--debug-info'], {
        cwd,
        env: {
          ...diagnosticEnv,
          ENVINFO_DEBUG: 'trace',
          UAPKG_RELEASE_SMOKE_SECRET: diagnosticSentinel,
        },
        encoding: 'utf8',
        timeout: 25_000,
        windowsHide: true,
      });
      if (diagnostic.error || diagnostic.status !== 0)
        throw new Error(`Packaged diagnostics failed: ${diagnostic.error?.message ?? diagnostic.stderr}`);
      const cliPath = descriptor?.kind === 'sea' ? command.executable : command.args[0];
      if (!cliPath) throw new Error('Packaged diagnostics have no expected CLI location.');
      assertPackagedDiagnostics(diagnostic, { cliPath, secret: diagnosticSentinel, utilitiesAvailable });
    }
    process.stdout.write(
      runChecked(
        process.execPath,
        [path.join(import.meta.dirname, 'LifecycleSmoke.ts'), command.executable, ...command.args],
        scratch,
      ),
    );
    const invalid = spawnSync(command.executable, [...command.args, 'release-smoke-unknown-command'], {
      cwd,
      env,
      encoding: 'utf8',
    });
    if (invalid.status === 0) throw new Error('Unknown command should preserve a nonzero exit status.');
    if (descriptor?.kind === 'sea') {
      const probe = path.join(engineRoot, '../sea-smoke', `probe${process.platform === 'win32' ? '.exe' : ''}`);
      process.stdout.write(
        runChecked(probe, [], cwd, { ...env, UAPKG_RELEASE_SMOKE_KEYRING: options.keyring ? '1' : '0' }),
      );
    } else {
      const probe = path.join(scratch, 'probe.mjs');
      writeFileSync(probe, renderRuntimeSmoke(engineRoot, options.keyring ?? false));
      process.stdout.write(runChecked(command.executable, [probe], cwd, env));
    }
    if (options.native && options.launcher) smokePackagedTerminal(engineRoot, options.launcher);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

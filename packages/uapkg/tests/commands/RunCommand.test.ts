import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import * as runner from '@uapkg/script-runner';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { UAPKGApplication } from '../../src/app/UAPKGApplication.ts';
import { createUAPKGCommandLineFactory } from '../../src/cli/UAPKGCommandLine.ts';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string;
let game: string;
let profile: string;

function writeJson(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}

async function runJson(directory: string, args: string[], expected = 0) {
  return JSON.parse(await fixtureCli(directory, ['run', '--json', ...args], expected));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uapkg run-'));
  profile = join(root, 'profile');
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, profile);
  game = join(root, 'Game');
  writeJson(join(game, 'uapkg.json'), {
    kind: 'project',
    name: 'game',
    version: '1.0.0',
    scripts: { build: 'exit 0', 'test:inventory': 'exit 19' },
    lifecycle: { scripts: { postinstall: 'setup.mjs' } },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('lists only named scripts, even in quiet mode, without running any of them', async () => {
  writeJson(join(game, '.uapkg', 'config.json'), { term: { quiet: true } });
  const run = vi.spyOn(runner, 'runScript');
  const listing = await fixtureCli(game, ['run']);
  expect(listing).toContain('build: exit 0');
  expect(listing).toContain('test:inventory: exit 19');
  expect(listing).not.toContain('postinstall');
  expect(run).not.toHaveBeenCalled();
});

it('lists an empty script set and allows an optional script in existing manifests', async () => {
  writeJson(join(game, 'uapkg.json'), { kind: 'project', name: 'game', version: '1.0.0' });
  expect(await fixtureCli(game, ['run'])).toContain('No scripts');
  await fixtureCli(game, ['run', 'test', '--if-present']);
  expect(await fixtureCli(game, ['run', 'test'], 1)).toContain('test');
});

it('accepts a script named help via the explicit name option', async () => {
  writeJson(join(game, 'uapkg.json'), {
    kind: 'project',
    name: 'game',
    version: '1.0.0',
    scripts: { help: 'exit 17' },
  });
  await fixtureCli(game, ['run', '--name=help'], 17);
});

it('runs only the selected script from the nearest manifest and forwards literal arguments and exit status', async () => {
  const plugin = join(game, 'Plugins', 'Inventory');
  const source = join(plugin, 'Source');
  mkdirSync(source, { recursive: true });
  writeJson(join(plugin, 'uapkg.json'), {
    kind: 'plugin',
    name: 'inventory',
    version: '1.0.0',
    scripts: { 'pretest:inventory': 'exit 11', 'test:inventory': 'node record.cjs' },
  });
  writeFileSync(
    join(plugin, 'record.cjs'),
    "require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2))); process.exitCode = 23;",
  );
  const args = [
    '--help',
    '--cli-version',
    '001',
    '3.00',
    '',
    '--if-present',
    '--project',
    '--dry-run',
    '--json',
    '--debug-info',
    'two words',
    '--',
  ];
  await fixtureCli(source, ['run', 'test:inventory', '--if-present', '--', ...args], 23);
  expect(JSON.parse(readFileSync(join(plugin, 'args.json'), 'utf8'))).toEqual(args);
  expect(existsSync(join(plugin, '.uapkg'))).toBe(false);
  expect(await fixtureCli(source, ['run', 'build'], 1)).toContain('build');
});

it('sets child-only metadata for the selected manifest and keeps the original INIT_CWD', async () => {
  const plugin = join(game, 'Plugins', 'Inventory');
  const source = join(plugin, 'Source');
  mkdirSync(source, { recursive: true });
  for (const [cwd, kind, name, version] of [
    [plugin, 'plugin', 'inventory', '2.0.0'],
    [game, 'project', 'game', '1.0.0'],
  ] as const) {
    const manifest = join(cwd, 'uapkg.json');
    writeJson(manifest, { kind, name, version, scripts: { test: 'node record.cjs' } });
    const expected = {
      INIT_CWD: source,
      UAPKG_PACKAGE_NAME: name,
      UAPKG_PACKAGE_VERSION: version,
      UAPKG_PACKAGE_KIND: kind,
      UAPKG_PACKAGE_JSON: manifest,
      UAPKG_SCRIPT_NAME: 'test',
    };
    const keys = Object.keys(expected);
    for (const key of keys) vi.stubEnv(key, 'inherited-from-parent');
    writeFileSync(
      join(cwd, 'record.cjs'),
      `require('node:fs').writeFileSync('env.json', JSON.stringify(process.env, ${JSON.stringify(keys)}));`,
    );
    await fixtureCli(source, kind === 'project' ? ['run', 'test', '--project'] : ['run', 'test']);
    expect(JSON.parse(readFileSync(join(cwd, 'env.json'), 'utf8'))).toEqual(expected);
    for (const key of keys) expect(process.env[key]).toBe('inherited-from-parent');
  }
});

it('lists and previews host scripts using the project config without starting a process', async () => {
  const plugin = join(game, 'Plugins', 'Inventory');
  writeJson(join(plugin, 'uapkg.json'), {
    kind: 'plugin',
    name: 'inventory',
    version: '1.0.0',
    scripts: { build: 'exit 9' },
  });
  writeJson(join(plugin, '.uapkg', 'config.json'), { exec: { shell: 'plugin-shell' } });
  writeJson(join(game, '.uapkg', 'config.json'), { exec: { shell: 'game-shell' } });
  const run = vi.spyOn(runner, 'runScript').mockResolvedValue(0);
  const paths = { cwd: game, manifest: join(game, 'uapkg.json'), initCwd: plugin };
  expect(await runJson(plugin, ['--project'])).toMatchObject({
    status: 'ok',
    command: 'run',
    diagnostics: [],
    data: { ...paths, scripts: { build: 'exit 0', 'test:inventory': 'exit 19' } },
  });
  const args = ['--json', 'two words', '001'];
  expect(await runJson(plugin, ['--project', 'build', '--dry-run', '--', ...args])).toMatchObject({
    status: 'ok',
    command: 'run',
    diagnostics: [],
    data: { ...paths, name: 'build', command: 'exit 0', shell: 'game-shell', args, dryRun: true },
  });
  const text = await fixtureCli(plugin, ['run', 'build', '--dry-run']);
  expect(text).toContain('exit 9');
  expect(text).toContain('plugin-shell');
  expect(run).not.toHaveBeenCalled();
});

it('requires an enclosing project even for optional scripts', async () => {
  writeJson(join(root, 'uapkg.json'), { kind: 'plugin', name: 'standalone', version: '1.0.0' });
  expect(await runJson(root, ['--project', 'missing', '--dry-run', '--if-present'], 1)).toMatchObject({
    status: 'error',
    command: 'run',
    diagnostics: [{ code: 'PROJECT_MANIFEST_REQUIRED' }],
  });
});

it('returns a JSON diagnostic when flags or arguments require a script name', async () => {
  for (const args of [['--if-present'], ['--', 'extra']]) {
    expect(await runJson(game, args, 1)).toMatchObject({
      status: 'error',
      diagnostics: [{ code: 'SCRIPT_NAME_REQUIRED' }],
    });
  }
});

it('rejects live --json before launching or skipping a script and explains both alternatives', async () => {
  const run = vi.spyOn(runner, 'runScript').mockResolvedValue(0);
  const error = JSON.parse(await fixtureCli(game, ['run', 'build', '--json'], 1));
  expect(error.status).toBe('error');
  expect(error.diagnostics[0].code).toBe('SCRIPT_JSON_UNSUPPORTED');
  expect(error.diagnostics[0].message).toContain('uapkg run build --dry-run --json');
  expect(error.diagnostics[0].message).toContain('uapkg run build -- --json');
  expect(await runJson(game, ['--project', 'missing', '--if-present'], 1)).toMatchObject({
    status: 'error',
    diagnostics: [{ code: 'SCRIPT_JSON_UNSUPPORTED' }],
  });
  expect(run).not.toHaveBeenCalled();
});

it('supports JSON for listings and dry runs, including missing optional scripts', async () => {
  expect(await runJson(game, [])).toMatchObject({ status: 'ok', data: { scripts: { build: 'exit 0' } } });
  expect(await runJson(game, ['missing', '--dry-run', '--if-present'])).toMatchObject({
    status: 'ok',
    data: { dryRun: true, skipped: true },
  });
  expect(await runJson(game, ['missing', '--dry-run'], 1)).toMatchObject({
    status: 'error',
    diagnostics: [{ code: 'SCRIPT_NOT_FOUND' }],
  });
});

it('applies --if-present only to missing script names', async () => {
  expect(await fixtureCli(game, ['run', 'toString'], 1)).toContain('toString');
  expect(await fixtureCli(game, ['run', 'postinstall'], 1)).toContain('uapkg run');
  await fixtureCli(game, ['run', '--if-present', 'missing']);
  await fixtureCli(game, ['run', 'missing', '--if-present']);
  await fixtureCli(game, ['run', 'missing', '--', '--if-present'], 1);
  await fixtureCli(root, ['run', '--if-present', 'missing'], 1);
  writeJson(join(game, 'uapkg.json'), { kind: 'project', name: 'game', version: '1.0.0', scripts: { test: false } });
  expect(await fixtureCli(game, ['run', 'test', '--if-present'], 1)).toContain('scripts');
});

it('reports an unavailable shell even with --if-present', async () => {
  writeJson(join(game, '.uapkg', 'config.json'), { exec: { shell: join(root, 'missing-shell') } });
  expect(await fixtureCli(game, ['run', 'build', '--if-present'], 1)).toContain('exec.shell');
});

it('uses the invocation directory for shell overrides and the manifest directory for execution', async () => {
  const source = join(game, 'Source');
  const nested = join(source, 'Private');
  mkdirSync(nested, { recursive: true });
  const run = vi.spyOn(runner, 'runScript').mockResolvedValue(0);
  for (const [directory, shell] of [
    [profile, 'global-shell'],
    [join(source, '.uapkg'), 'intermediary-shell'],
    [join(nested, '.uapkg'), 'local-shell'],
  ] as const) {
    writeJson(join(directory, 'config.json'), { exec: { shell } });
    await fixtureCli(nested, ['run', 'build']);
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ shell, cwd: game, command: 'exit 0' }));
  }
});

it('honors quiet and verbose settings without writing to script stdout', async () => {
  const file = join(game, '.uapkg', 'config.json');
  const run = vi.spyOn(runner, 'runScript').mockResolvedValue(0);
  writeJson(file, { term: { quiet: true } });
  expect(await fixtureCli(game, ['run', 'build'])).toBe('');
  writeJson(file, { exec: { shell: 'my-shell' }, term: { verbose: true } });
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const command = createUAPKGCommandLineFactory().createRun('build', { cwd: game, args: ['--json'] });
  expect(await new UAPKGApplication().run(command)).toBe(0);
  expect(stdout).not.toHaveBeenCalled();
  expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ args: ['--json'] }));
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('my-shell'));
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(game));
});

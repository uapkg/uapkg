import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  discoverEngine,
  discoverProjectEngine,
  findNearestUProject,
  formatEngineAgent,
  readEngineAssociation,
  type EngineVersion,
} from '../src/index.ts';
import { parseInstallIni, parseLauncherManifest } from '../src/registrations.ts';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('../src/registrations.ts', async (original) => ({
  ...(await original<typeof import('../src/registrations.ts')>()),
  registeredRoots: lookup,
}));

let sandbox: string;
beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'uapkg-ue-'));
  lookup.mockReset().mockResolvedValue({ roots: [], readFailed: false });
});
afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

async function install(root: string, metadata?: string): Promise<string> {
  await mkdir(join(root, 'Engine', 'Binaries'), { recursive: true });
  await mkdir(join(root, 'Engine', 'Build'), { recursive: true });
  if (metadata !== undefined) await writeFile(join(root, 'Engine', 'Build', 'Build.version'), metadata);
  return realpath(root);
}

async function project(directory: string, json: string) {
  await mkdir(directory, { recursive: true });
  const filename = join(directory, 'Example.uproject');
  await writeFile(filename, json);
  return filename;
}

const version = JSON.stringify({
  MajorVersion: 5,
  MinorVersion: 7,
  PatchVersion: 3,
  BranchName: '++Studio/Release "雪"',
  Changelist: 512,
  CompatibleChangelist: 480,
  IsLicenseeVersion: 1,
  IsPromotedBuild: 0,
  BuildId: 'custom',
});

describe('Unreal project and engine discovery', () => {
  it('finds the nearest project, preserves its BOM-prefixed association and reads the registered engine once', async () => {
    const dir = join(sandbox, 'Work');
    const child = join(dir, 'Source', 'Nested');
    const root = await install(join(sandbox, 'Unrelated folder'), version);
    await mkdir(child, { recursive: true });
    await project(sandbox, '{}');
    const filename = await project(dir, '\uFEFF{"EngineAssociation":"UEI5.7.3"}');
    lookup.mockResolvedValue({ roots: [join(root, 'Engine')], readFailed: false });
    await expect(findNearestUProject(child)).resolves.toEqual({ status: 'project', projectPath: filename });
    const [byProject, byAlias] = await Promise.all([discoverProjectEngine(child), discoverEngine('UEI5.7.3')]);
    expect(byProject).toEqual({ ...byAlias, projectPath: filename });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('UEI5.7.3');
    expect(byProject).toEqual({
      status: 'found',
      root,
      projectPath: filename,
      version: {
        major: 5,
        minor: 7,
        patch: 3,
        branch: '++Studio/Release "雪"',
        changelist: 512,
        compatibleChangelist: 480,
        isLicenseeVersion: true,
        isPromotedBuild: false,
        buildId: 'custom',
        source: 'Build.version',
      },
    });
    expect(formatEngineAgent(byProject)).toBe('5.7.3/++Studio/Release "雪"');
    await writeFile(filename, 'invalid');
    expect(await discoverEngine(await readEngineAssociation(filename))).toEqual(byProject);
  });

  it('anchors relative paths to each descriptor, supports absolute roots and shares cached metadata by root', async () => {
    const [first, second] = await Promise.all(
      ['RepoA', 'RepoB'].map(async (name) => {
        const work = join(sandbox, name);
        const root = await install(join(work, 'UE'), version);
        const filename = await project(join(work, 'Project'), JSON.stringify({ EngineAssociation: '..\\UE' }));
        const resolved = await discoverEngine(await readEngineAssociation(filename));
        const absolute = await discoverEngine(root);
        expect(resolved).toEqual({ ...absolute, projectPath: filename });
        if (resolved.status === 'found' && absolute.status === 'found') expect(resolved.version).toBe(absolute.version);
        expect(resolved).toMatchObject({ status: 'found', root });
        return resolved;
      }),
    );
    expect(first).not.toBe(second);
    await expect(discoverEngine('../UE')).resolves.toEqual({ status: 'engine-not-found' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['{}', '{"EngineAssociation":""}', '{"EngineAssociation":42}'])(
    'recovers the enclosing engine for %s',
    async (json) => {
      const root = await install(join(sandbox, 'Depot'), version);
      const dir = join(root, 'Games', 'Project');
      await project(dir, json);
      await expect(discoverProjectEngine(dir)).resolves.toMatchObject({ status: 'found', root });
    },
  );

  it('does not replace an explicit unresolved association with an ancestor engine', async () => {
    const root = await install(join(sandbox, 'Other'), version);
    const dir = join(root, 'Game');
    await project(dir, '{"EngineAssociation":"unregistered"}');
    await expect(discoverProjectEngine(dir)).resolves.toEqual({
      status: 'engine-not-found',
      projectPath: join(dir, 'Example.uproject'),
    });
  });

  it('distinguishes search, descriptor, association, and named lookup failures', async () => {
    await expect(discoverProjectEngine(sandbox)).resolves.toEqual({ status: 'project-not-found' });
    const ambiguous = join(sandbox, 'Several');
    await project(ambiguous, '{}');
    await writeFile(join(ambiguous, 'Another.uproject'), '{}');
    await expect(discoverProjectEngine(ambiguous)).resolves.toEqual({ status: 'ambiguous-project' });
    const invalid = await project(join(sandbox, 'Invalid'), 'not-json');
    await expect(discoverProjectEngine(dirname(invalid))).resolves.toEqual({
      status: 'invalid-project',
      projectPath: invalid,
    });
    const empty = await project(join(sandbox, 'Empty'), '{}');
    await expect(discoverProjectEngine(dirname(empty))).resolves.toEqual({
      status: 'engine-association-not-set',
      projectPath: empty,
    });
    await expect(discoverProjectEngine(join(sandbox, 'Missing'))).resolves.toEqual({ status: 'read-failed' });
  });

  it('reads literal version defines when Build.version is malformed and keeps an unreadable version distinct from a missing root', async () => {
    const root = await install(join(sandbox, 'Header'), '{"MajorVersion":"5"}');
    const resources = join(root, 'Engine', 'Source', 'Runtime', 'Launch', 'Resources');
    await mkdir(resources, { recursive: true });
    await writeFile(
      join(resources, 'Version.h'),
      [
        '// #define ENGINE_MAJOR_VERSION 0',
        '#define ENGINE_MAJOR_VERSION 5',
        '#define ENGINE_MINOR_VERSION 6',
        '#define ENGINE_PATCH_VERSION 1 // patch',
        '#define BRANCH_NAME "++Depot+MyBranch"',
        '#define BUILT_FROM_CHANGELIST 10',
      ].join('\n'),
    );
    await expect(discoverEngine(root)).resolves.toMatchObject({
      status: 'found',
      version: {
        major: 5,
        minor: 6,
        patch: 1,
        branch: '++Depot+MyBranch',
        changelist: 10,
        source: 'Version.h',
      },
    });
    const empty = await install(join(sandbox, 'Without version'), '{');
    await expect(discoverEngine(empty)).resolves.toEqual({ status: 'metadata-unavailable', root: empty });
    const unreadable = await install(join(sandbox, 'Unreadable'));
    await mkdir(join(unreadable, 'Engine', 'Build', 'Build.version'));
    await expect(discoverEngine(unreadable)).resolves.toEqual({ status: 'read-failed', root: unreadable });
    await expect(discoverEngine(join(sandbox, 'Does not exist'))).resolves.toEqual({ status: 'engine-not-found' });
  });
});

it('maps Launcher AppName releases, explicit aliases, GUIDs and Linux release entries to roots', () => {
  expect([
    ...parseLauncherManifest(
      JSON.stringify({
        InstallationList: [
          { AppName: 'UE_5.7', InstallLocation: '/launcher/release' },
          { AppName: 'Unrelated', InstallLocation: '/other' },
        ],
      }),
    ),
  ]).toEqual([['5.7', '/launcher/release']]);
  const text = [
    '[Other]',
    '5.7=/incorrect',
    '[Installations]',
    'UE_5.7=/release',
    'UEI5.7.3=/engine=dev',
    '{A1234567-B123-C123-D123-E12345678901}=/custom',
    ';comment=ignored',
  ].join('\r\n');
  const linux = parseInstallIni(text, 'linux');
  expect(linux.get('5.7')).toBe('/release');
  expect(linux.get('uei5.7.3')).toBe('/engine=dev');
  expect(linux.get('a1234567-b123-c123-d123-e12345678901')).toBe('/custom');
  expect(parseInstallIni(text, 'darwin').has('5.7')).toBe(false);
});

it('bounds Unicode labels, retains valid raw branch characters and formats a fixed error vocabulary', () => {
  const agent = (branch: string) => {
    const metadata: EngineVersion = { major: 5, minor: 7, patch: 3, branch, source: 'Build.version' };
    return formatEngineAgent({ status: 'found', root: 'sensitive-path', version: metadata });
  };
  expect(agent('')).toBe('5.7.3/');
  expect(agent('x'.repeat(121))).toHaveLength(127);
  expect(agent('x'.repeat(117) + '🌟' + 'a'.repeat(9))).toEqual('5.7.3/' + 'x'.repeat(117) + '...');
  expect(agent('a\0\udc00🌟')).toBe('5.7.3/a��🌟');
  expect(formatEngineAgent({ status: 'metadata-unavailable', root: 'sensitive-path' })).toBe(
    'discovery/metadata-unavailable',
  );
  expect(formatEngineAgent({ status: 'time-cutoff' })).toBe('discovery/time-cutoff');
});

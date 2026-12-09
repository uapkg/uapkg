import { describe, expect, it } from 'vite-plus/test';
import { useForce, withForce } from '@uapkg/common';
import { UAPKGCommandLineFactory } from '../../src/cli/UAPKGCommandLine.ts';
import { UAPKGCommandLineParser } from '../../src/cli/parsing/UAPKGCommandLineParser.ts';

describe('package resolution command options', () => {
  it('recognizes the global force flag before and after a nested command', async () => {
    const parse = (...args: string[]) => new UAPKGCommandLineParser().parse(['node', 'uapkg', ...args]);
    for (const args of [
      ['--force', 'patch', 'update', 'mesh'],
      ['patch', 'update', 'mesh', '--force'],
    ]) {
      await expect(parse(...args)).resolves.toMatchObject({ command: 'patch', force: true });
    }
    expect((await parse('unlink', 'mesh', '--force=false')).force).toBeFalsy();
    expect((await parse('unlink', 'mesh', '--', '--force')).force).toBeFalsy();
  });

  it('isolates the force flag across concurrent invocations and nested operations', async () => {
    const run = (enabled: boolean) =>
      withForce(enabled, async () => {
        await Promise.resolve();
        const nested = withForce(!enabled, useForce);
        return [nested, useForce()];
      });
    expect(await Promise.all([run(true), run(false)])).toEqual([
      [false, true],
      [true, false],
    ]);
    expect(useForce()).toBe(false);
  });
  it.each([
    ['permissions', 'approve'],
    ['permissions', 'revoke'],
    ['lifecycle', 'retry'],
  ])('preserves an omitted or explicit registry for %s %s', async (command, action) => {
    const parser = new UAPKGCommandLineParser();
    const args = ['node', 'uapkg', command, action, '@studio/tool', '--capability', 'postinstall'];
    await expect(parser.parse(args)).resolves.toMatchObject({ packageName: '@studio/tool', registry: undefined });
    for (const registry of ['default', 'studio']) {
      await expect(parser.parse([...args, '--registry', registry])).resolves.toMatchObject({ registry });
    }
  });

  it.each([
    ['install', []],
    ['add', ['example@^1.0.0']],
    ['update', ['example']],
    ['remove', ['example']],
  ] as const)('parses --ignore-release-age independently of --force for %s', async (command, args) => {
    const parsed = await new UAPKGCommandLineParser().parse([
      'node',
      'uapkg',
      command,
      ...args,
      '--ignore-release-age',
      '--json',
    ]);
    expect(parsed).toMatchObject({ command, ignoreReleaseAge: true, outputFormat: 'json' });
    if (command !== 'remove') expect(parsed).toHaveProperty('force', false);
  });

  it('preserves update targets and recursive intent', async () => {
    await expect(
      new UAPKGCommandLineParser().parse([
        'node',
        'uapkg',
        'update',
        'example@^2.0.0',
        'other',
        '--recursive',
        '--ignore-release-age',
        '--force',
      ]),
    ).resolves.toMatchObject({
      command: 'update',
      specs: ['example@^2.0.0', 'other'],
      recursive: true,
      ignoreReleaseAge: true,
      force: true,
    });
  });

  it.each([
    ['install', []],
    ['add', ['mesh']],
    ['update', ['mesh']],
    ['remove', ['mesh']],
  ] as const)('parses independent one-run patch options for %s', async (command, args) => {
    const parser = new UAPKGCommandLineParser();
    const parse = (...flags: string[]) => parser.parse(['node', 'uapkg', command, ...args, ...flags]);
    for (const [flags, ignorePatchFailures, allowUnusedPatches] of [
      [[], false, false],
      [['--ignore-patch-failures'], true, false],
      [['--allow-unused-patches'], false, true],
      [['--ignore-patch-failures', '--allow-unused-patches'], true, true],
    ] as const) {
      await expect(parse(...flags)).resolves.toMatchObject({ ignorePatchFailures, allowUnusedPatches });
    }
  });

  it.each(['--ignore-patch-failures', '--allow-unused-patches'])('rejects %s in frozen installs', async (flag) => {
    await expect(new UAPKGCommandLineParser().parse(['node', 'uapkg', 'install', '--frozen', flag])).rejects.toThrow();
  });

  it.each(['--ignore-patch-failures', '--allow-unused-patches'])('rejects %s on unrelated commands', async (flag) => {
    await expect(new UAPKGCommandLineParser().parse(['node', 'uapkg', 'list', flag])).rejects.toThrow();
  });

  it('defaults to direct updates and age protection through the public factory', () => {
    const factory = new UAPKGCommandLineFactory(() => '/project');
    expect(factory.createInstall()).toMatchObject({ ignoreReleaseAge: false, frozen: false, force: false });
    expect(factory.createAdd('example')).toMatchObject({ ignoreReleaseAge: false });
    expect(factory.createUpdate()).toMatchObject({ recursive: false, ignoreReleaseAge: false, specs: [] });
    expect(factory.createRemove('example')).toMatchObject({ ignoreReleaseAge: false });
  });
});

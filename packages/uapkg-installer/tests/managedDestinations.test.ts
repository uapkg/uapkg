import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InstallPathSchema } from '@uapkg/common-schema';
import { LockfileSchema, ProjectManifestSchema } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { InstallPlanner } from '../src/core/InstallPlanner.ts';
import { pluginInstallPath } from '../src/core/LocalPluginCheckout.ts';
import { VerifiedReleaseStore } from '../src/core/VerifiedReleaseStore.ts';
import { workspaceInstallPath } from '../src/core/WorkspaceInstallPath.ts';

describe('managed plugin destinations', () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'uapkg-destination-'));
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });
  it.each(['.git', '.uapkg'])('protects %s behind a linked ancestor', async (reserved) => {
    await mkdir(join(workspace, reserved));
    await mkdir(join(workspace, 'Plugins'));
    await symlink(join(workspace, reserved), join(workspace, 'Plugins', 'uapkg'), 'junction');
    await expect(workspaceInstallPath(workspace, InstallPathSchema.parse('Plugins/uapkg/pkg'))).rejects.toThrow(
      'symbolic link',
    );
  });
  it('resolves project override paths before dependency paths and locked Git destinations', () => {
    const git = { url: 'https://example.com/mesh.git', commit: 'c'.repeat(40), path: 'Plugins/Locked' };
    const lock = LockfileSchema.parse({
      lockfileVersion: 1,
      packages: { mesh: { version: '1.0.0', registry: 'default', integrity: 'sha256:' + 'a'.repeat(64), git } },
    });
    const project = ProjectManifestSchema.parse({
      kind: 'project',
      name: 'game',
      version: '1.0.0',
      dependencies: { mesh: { version: '*', path: 'Plugins/mesh' } },
      overrides: { mesh: { version: '*', path: 'Plugins/GameFeatures/Mesh' } },
    });
    expect(pluginInstallPath('mesh', lock, project)).toBe('Plugins/GameFeatures/Mesh');
    expect(pluginInstallPath('mesh', lock, { ...project, overrides: undefined })).toBe('Plugins/mesh');
    expect(pluginInstallPath('mesh', lock)).toBe('Plugins/Locked');
  });
  it('plans the same Git destinations for installation and removal without disk state', async () => {
    const git = { url: 'https://example.com/mesh.git', commit: 'c'.repeat(40), subdirectory: 'Plugins/Source' };
    const entry = { version: '1.0.0', registry: 'default', integrity: 'sha256:' + 'a'.repeat(64), git };
    const lock = LockfileSchema.parse({
      lockfileVersion: 1,
      packages: { '@studio/mesh': entry, other: { ...entry, git: { ...git, path: 'Plugins/Other' } } },
    });
    const planner = new InstallPlanner({} as RegistryCore);
    const add = await planner.plan(lock, null, new Map());
    const remove = await planner.plan({ lockfileVersion: 1, packages: {} }, lock, new Map());
    for (const [type, plan] of [
      ['add', add],
      ['remove', remove],
    ] as const) {
      expect(plan.ok && plan.value.actions).toMatchObject([
        { type, packageName: '@studio/mesh', path: 'Plugins/uapkg/@studio/mesh' },
        { type, packageName: 'other', path: 'Plugins/Other' },
      ]);
    }
  });
  it('remembers a custom path when the lock entry was already dropped', async () => {
    const receipts = join(workspace, '.uapkg', 'state', 'installed');
    await mkdir(receipts, { recursive: true });
    const receiptName = createHash('sha256').update('mesh').digest('hex') + '.json';
    const location = 'Plugins/ThirdParty/Mesh';
    await writeFile(
      join(receipts, receiptName),
      JSON.stringify({ packageName: 'mesh', version: '1.0.0', installedPath: join(workspace, location) }),
    );
    const orphans = await new VerifiedReleaseStore().orphaned(workspace, []);
    const plan = await new InstallPlanner({} as RegistryCore).plan(
      { lockfileVersion: 1, packages: {} },
      null,
      new Map(),
      orphans,
    );
    expect(plan.ok && plan.value.actions).toContainEqual(
      expect.objectContaining({ type: 'remove', packageName: 'mesh', path: location }),
    );
  });
});

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InstallPathSchema } from '@uapkg/common-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { InstallPlanner } from '../src/core/InstallPlanner.ts';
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
    await symlink(join(workspace, reserved), join(workspace, 'Plugins', 'alias'), 'junction');
    await expect(workspaceInstallPath(workspace, InstallPathSchema.parse('Plugins/alias/pkg'))).rejects.toThrow(
      'symbolic link',
    );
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

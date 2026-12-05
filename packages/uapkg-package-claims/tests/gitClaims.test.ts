import { describe, expect, it } from 'vite-plus/test';
import { GitDependencySchema, LockDependencySchema } from '@uapkg/package-manifest-schema';
import { RegistryDependencyDeclarationSchema } from '@uapkg/registry-schema';
import { ClaimedDependencySchema } from '../src/schema/PackageClaimsSchema.ts';

const url = 'https://example.test/source.git';
const commit = 'a'.repeat(40);
const integrity = `sha256:${'a'.repeat(64)}`;
describe('Git source claims', () => {
  it('preserves validated Git declarations in the registry and claim schemas', () => {
    expect(GitDependencySchema.safeParse({ git: url, branch: 'dev', subdirectory: 'Plugins/Widget' }).success).toBe(
      true,
    );
    expect(RegistryDependencyDeclarationSchema.safeParse({ git: url, version: '*', branch: 'dev' }).success).toBe(true);
    expect(ClaimedDependencySchema.safeParse({ git: url, version: '*', branch: 'dev' }).success).toBe(true);
  });
  it.each([
    'https://user:secret@example.test/repo',
    'ssh://user:secret@example.test/repo',
    'file:///tmp/repo',
    '../local',
    'http://example.test/repo',
  ])('rejects unsafe Git URL %s throughout the contract', (git) => {
    expect(GitDependencySchema.safeParse({ git }).success).toBe(false);
    expect(RegistryDependencyDeclarationSchema.safeParse({ git }).success).toBe(false);
    expect(ClaimedDependencySchema.safeParse({ git, version: '*' }).success).toBe(false);
    expect(
      LockDependencySchema.safeParse({ version: '1.0.0', registry: 'default', integrity, git: { url: git, commit } })
        .success,
    ).toBe(false);
  });
  it.each([
    { version: '*', branch: 'main' },
    { version: '*', git: url, registry: 'default' },
    { version: '^1.0.0', git: url },
    { version: '*', git: url, branch: 'main', commit },
    { version: '*', git: url, branch: '../invalid' },
    { version: '*', git: url, subdirectory: '../outside' },
  ])('rejects inconsistent claim %o', (claim) => {
    expect(ClaimedDependencySchema.safeParse(claim).success).toBe(false);
  });
  it('accepts supported SSH usernames and rejects unsafe hosts and repository paths', () => {
    expect(GitDependencySchema.safeParse({ git: 'developer@example.test:org/repo.git' }).success).toBe(true);
    for (const git of ['git@-example.test:org/repo.git', 'ssh://-example.test/repo', 'git://user@example.test/repo']) {
      expect(GitDependencySchema.safeParse({ git }).success).toBe(false);
    }
    expect(GitDependencySchema.safeParse({ git: url, subdirectory: 'Plugins/invalid:name' }).success).toBe(false);
  });
});

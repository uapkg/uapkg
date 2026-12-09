import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { readReleaseNotes } from '../ReleaseNotes.ts';

const version = '1.9.1';
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'uapkg-release-notes-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function writePackage(directory: string, name: string, body?: string, changelogVersion = version) {
  const location = path.join(root, directory);
  mkdirSync(location, { recursive: true });
  writeFileSync(path.join(location, 'package.json'), JSON.stringify({ name, version }));
  if (body !== undefined)
    writeFileSync(path.join(location, 'CHANGELOG.md'), `# ${name}\n\n## ${changelogVersion}\n\n${body}\n`);
}

describe('CLI family release notes', () => {
  it('recovers a library-only fix once from the matching version and keeps launcher notes independent', () => {
    const deps = '- Updated dependencies []:\n  - @uapkg/schema@1.9.1';
    const fix = '- Use one lockfile format for registry and Git dependencies.';
    writePackage('packages/uapkg', '@uapkg/cli', `### Patch Changes\n\n${deps}`);
    writePackage('packages/manifest', '@uapkg/manifest', `### Patch Changes\n\n${fix}\n\n${deps}`);
    writePackage('packages/schema', '@uapkg/schema', `### Patch Changes\n\n${fix}`);
    writePackage('packages/unrelated', '@uapkg-tools/helper', '### Patch Changes\n\n- Outside the CLI family.');
    writePackage('packages/later', '@uapkg/later', '### Patch Changes\n\n- Changed later.', '1.9.10');
    writePackage('packages/new', '@uapkg/new');
    const launcher = '### Patch Changes\n\n- Improve the launcher installer.';
    writePackage('launcher', 'uapkg-launcher', launcher);

    expect(readReleaseNotes('cli', version, root)).toBe(`### Patch Changes\n\n${fix}`);
    expect(readReleaseNotes('launcher', version, root)).toBe(launcher);
  });

  it('keeps a shared change at its highest bump and preserves distinct entries from the same commit', () => {
    const commit = '[`abc1234`](https://github.com/uapkg/uapkg/commit/abc1234)';
    const shared = [
      `- ${commit} - Add a plugin workflow.`,
      '',
      '  Steps for a linked plugin:',
      '  - Preview its changes.',
      '  - Apply its patch.',
      '',
      '  ~~~md',
      '  ## 1.0.0',
      '  - This is an example.',
      '  ~~~',
    ].join('\n');
    const separate = `- ${commit} - Fix plugin discovery on Linux.`;
    writePackage('packages/uapkg', '@uapkg/cli', `### Patch Changes\n\n${shared}\n\n${separate}`);
    writePackage('packages/installer', '@uapkg/installer', `### Minor Changes\n\n${shared}`);

    expect(readReleaseNotes('cli', version, root)).toBe(
      `### Minor Changes\n\n${shared}\n\n### Patch Changes\n\n${separate}`,
    );
  });

  it('retains external dependencies once and preserves ordinary prose mentioning scoped packages', () => {
    const dependency = '  - @another-scope/helper@2.0.0';
    const summary = '- Use `@uapkg/schema` to validate manifests.';
    const updates = '- Updated dependencies []:\n  - @uapkg/schema@1.9.1\n' + dependency;
    writePackage('packages/uapkg', '@uapkg/cli', `### Patch Changes\n\n${summary}\n\n${updates}`);
    writePackage('packages/schema', '@uapkg/schema', `### Patch Changes\n\n${updates}`);

    const notes = readReleaseNotes('cli', version, root);
    expect(notes).toContain(summary);
    expect(notes).toContain(`- Updated dependencies:\n${dependency}`);
    expect(notes.split(dependency)).toHaveLength(2);
    expect(notes).not.toContain('@uapkg/schema@1.9.1');
  });

  it('combines overlapping dependency updates and their commit links into a single list', () => {
    const [first, shared, last] = ['abc1234', 'def5678', 'fed9876'].map(
      (sha) => `[\`${sha}\`](https://github.com/uapkg/uapkg/commit/${sha})`,
    );
    writePackage('packages/uapkg', '@uapkg/cli', '');
    writePackage(
      'packages/a',
      '@uapkg/a',
      `### Patch Changes\n\n- Updated dependencies [${first}, ${shared}]:\n  - one@1.0.0\n  - two@2.0.0`,
    );
    writePackage(
      'packages/b',
      '@uapkg/b',
      `### Patch Changes\n\n- Updated dependencies [${shared}, ${last}]:\n  - two@2.0.0\n  - three@3.0.0`,
    );

    expect(readReleaseNotes('cli', version, root)).toBe(
      `### Patch Changes\n\n- Updated dependencies [${first}, ${shared}, ${last}]:\n  - one@1.0.0\n  - two@2.0.0\n  - three@3.0.0`,
    );
  });
});

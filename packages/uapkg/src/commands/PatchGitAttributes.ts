import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { patchTreePath } from '@uapkg/package-manifest';

const run = promisify(execFile);

async function git(args: string[], cwd: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_ATTR_NOSYSTEM: '1' };
  // A command invoked by a Git hook can inherit another index or repository.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_ATTR_SOURCE'])
    delete env[key];
  try {
    const { stdout } = await run('git', args, { cwd, env, windowsHide: true });
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(
        'Saving a patch in this Git project requires Git to check its line-ending rules. Install Git or add it to PATH, then retry the patch update.',
        { cause: error },
      );
    throw error;
  }
}

async function exists(path: string) {
  return !!(await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }));
}

function portablePath(from: string, to: string) {
  return relative(from, to).split(sep).join('/');
}

async function textAttribute(repo: string, file: string, gitDir?: string) {
  const args = gitDir ? ['--git-dir=' + gitDir, '--work-tree=' + repo] : [];
  const stdout = await git(
    [...args, '-c', 'core.attributesFile=' + devNull, 'check-attr', '-z', 'text', '--', file],
    repo,
  );
  return stdout.split('\0')[2];
}

/** Only project attributes travel with the patch. Ignore machine-local attributes when deciding whether to add a rule. */
async function sharedTextIsUnset(repo: string, file: string) {
  if ((await textAttribute(repo, file)) !== 'unset') return false;
  const stdout = await git(['rev-parse', '--git-path', 'info/attributes'], repo);
  if (!(await exists(resolve(repo, stdout.trimEnd())))) return true;
  // With a local override, ask Git to evaluate the same worktree without .git/info/attributes.
  const gitDir = await mkdtemp(join(tmpdir(), 'uapkg-patch-attributes-'));
  try {
    await git(['init', '--bare', '--template=', gitDir], gitDir);
    return (await textAttribute(repo, file, gitDir)) === 'unset';
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}

export async function planPatchAttributes(workspace: string, file: string) {
  const patch = await patchTreePath(workspace, file);
  let repo = dirname(patch);
  while (!(await exists(join(repo, '.git')))) {
    const parent = dirname(repo);
    if (parent === repo) return;
    repo = parent;
  }
  if (basename(file).toLowerCase() === '.gitattributes')
    throw new Error('Choose a patch filename other than .gitattributes in uapkg.json.');
  const repoFile = portablePath(repo, patch);
  if (await sharedTextIsUnset(repo, repoFile)) return;

  // Use the project manifest directory, or the nearest existing attributes file with higher precedence.
  let directory = dirname(patch);
  while (directory !== resolve(workspace) && directory !== repo && !(await exists(join(directory, '.gitattributes'))))
    directory = dirname(directory);
  const name = portablePath(workspace, join(directory, '.gitattributes'));
  const attributes = await patchTreePath(workspace, name);
  const bytes = await readFile(attributes).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (bytes && (!isUtf8(bytes) || bytes.includes(0)))
    throw new Error(`Git attributes file "${name}" must be UTF-8 to add a patch line-ending rule.`);
  const expected = bytes?.toString('utf8') ?? null;
  const lineEnding = expected?.includes('\r\n') ? '\r\n' : '\n';
  const prefix = expected && !expected.endsWith('\n') ? expected + lineEnding : (expected ?? '');
  // Anchor the literal name. JSON quoting supplies Git's C-style quoting for spaces and escaped glob characters.
  const literal = '/' + portablePath(directory, patch).replaceAll('[', '\\[');
  const pattern = /\s|\\/.test(literal) ? JSON.stringify(literal) : literal;
  const contents = prefix + pattern + ' -text' + lineEnding;
  return {
    edit: { name, expected, contents },
    verify: async () => {
      if ((await textAttribute(repo, repoFile)) !== 'unset')
        throw new Error(
          `Git still converts line endings for "${file}". Check the rule for this path in .git/info/attributes and retry.`,
        );
    },
  };
}
